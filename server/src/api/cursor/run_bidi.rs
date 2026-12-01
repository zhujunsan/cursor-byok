//! Accepts Grok Build's bidirectional `AgentService/Run` stream.
//!
//! The renamed client sends `AgentClientMessage` frames on this stream instead
//! of pairing `RunSSE` with `BidiAppend`. Official models are replayed upstream.
//! Configured models stay on the local transport.

use axum::{
    body::Body,
    http::{header, HeaderMap, HeaderValue, Request, Response},
};
use bytes::{Bytes, BytesMut};
use prost::Message;
use tokio_stream::StreamExt;

use crate::{
    api::cursor::{
        bidi::{self, DecodedAppend},
        proxy::{self, CursorProxy},
        run_sse,
    },
    cursor::{
        protocol::{connect, proto::agent::v1 as agent},
        transport::{TransportParent, TransportRegistry},
    },
    Error, Result,
};

pub async fn handle(
    registry: TransportRegistry,
    proxy: CursorProxy,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (parts, body) = request.into_parts();
    let request_id = header_text(&parts.headers, "x-request-id")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| Error::Protocol("Agent Run requires x-request-id".into()))?
        .to_owned();
    let parent = parent_headers(&parts.headers)?;
    let mut incoming = Incoming::new(body);
    let mut pending = Vec::new();
    let local = loop {
        let Some(envelope) = incoming.next_envelope().await? else {
            break existing_route(&registry, &request_id).await;
        };
        let Some(message) = message_from_envelope(&envelope)? else {
            break existing_route(&registry, &request_id).await;
        };
        let decoded = DecodedAppend {
            request_id: request_id.clone(),
            seqno: pending.len() as i64,
            message,
        };
        let decision = route_message(&registry, &decoded).await?;
        pending.push((envelope, decoded));
        if let Some(local) = decision {
            break Some(local);
        }
    };
    let Some(local) = local else {
        return Err(Error::Protocol(
            "first Agent Run message must select a model".into(),
        ));
    };
    if !local {
        registry.mark_upstream(&request_id).await;
        let envelopes = pending.into_iter().map(|(envelope, _)| envelope).collect();
        let request = Request::from_parts(parts, incoming.replay(envelopes));
        return proxy::forward(axum::Extension(proxy), request).await;
    }

    let next_seqno = pending.len() as i64;
    for (_, decoded) in pending {
        bidi::append(&registry, decoded, parent.clone()).await?;
    }
    let registry_reader = registry.clone();
    let request_id_reader = request_id.clone();
    tokio::spawn(async move {
        let mut seqno = next_seqno;
        loop {
            let envelope = match incoming.next_envelope().await {
                Ok(Some(envelope)) => envelope,
                Ok(None) => break,
                Err(error) => {
                    tracing::warn!(%error, %request_id_reader, "agent run body failed");
                    break;
                }
            };
            let message = match message_from_envelope(&envelope) {
                Ok(Some(message)) => message,
                Ok(None) => break,
                Err(error) => {
                    tracing::warn!(%error, %request_id_reader, "agent run frame rejected");
                    break;
                }
            };
            let decoded = DecodedAppend {
                request_id: request_id_reader.clone(),
                seqno,
                message,
            };
            seqno += 1;
            if let Err(error) = bidi::append(&registry_reader, decoded, parent.clone()).await {
                tracing::warn!(%error, %request_id_reader, "agent run append failed");
                break;
            }
        }
    });

    let mut response = run_sse::stream(&registry, &request_id).await?;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/connect+proto"),
    );
    Ok(response)
}

async fn route_message(
    registry: &TransportRegistry,
    decoded: &DecodedAppend,
) -> Result<Option<bool>> {
    let Some(model_id) = decoded.model_id() else {
        return Ok(existing_route(registry, &decoded.request_id).await);
    };
    let local = model_id.starts_with(crate::plugin::ADAPTER_ID_PREFIX)
        || registry.store().model(model_id).await?.is_some();
    tracing::info!(
        request_id = decoded.request_id,
        model_id,
        local,
        "routing Grok Build Agent Run"
    );
    Ok(Some(local))
}

async fn existing_route(registry: &TransportRegistry, request_id: &str) -> Option<bool> {
    if registry.local(request_id).await.is_some() {
        Some(true)
    } else if registry.upstream(request_id).await {
        Some(false)
    } else {
        None
    }
}

fn message_from_envelope(envelope: &Bytes) -> Result<Option<agent::AgentClientMessage>> {
    if envelope.len() < 5 {
        return Err(Error::Protocol("truncated Agent Run frame".into()));
    }
    let flags = envelope[0];
    if flags & connect::END_STREAM_FLAG != 0 {
        return Ok(None);
    }
    if flags != 0 {
        return Err(Error::Protocol(format!(
            "compressed Agent Run frame is unsupported: flags={flags}"
        )));
    }
    Ok(Some(agent::AgentClientMessage::decode(&envelope[5..])?))
}

fn parent_headers(headers: &HeaderMap) -> Result<Option<TransportParent>> {
    let request_id = header_text(headers, "x-parent-request-id")?;
    let tool_call_id = header_text(headers, "x-parent-agent-tool-call-id")?;
    match (request_id, tool_call_id) {
        (None, None) => Ok(None),
        (request_id, tool_call_id) => Ok(Some(TransportParent {
            request_id: request_id.map(str::to_owned),
            tool_call_id: tool_call_id.map(str::to_owned),
        })),
    }
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>> {
    headers
        .get(name)
        .map(|value| value.to_str())
        .transpose()
        .map_err(|error| Error::Protocol(format!("invalid {name} header: {error}")))
}

struct Incoming {
    stream: axum::body::BodyDataStream,
    buffer: BytesMut,
    done: bool,
}

impl Incoming {
    fn new(body: Body) -> Self {
        Self {
            stream: body.into_data_stream(),
            buffer: BytesMut::new(),
            done: false,
        }
    }

    async fn next_envelope(&mut self) -> Result<Option<Bytes>> {
        loop {
            if let Some(frame) = next_frame(&mut self.buffer)? {
                return Ok(Some(frame));
            }
            if self.done {
                return if self.buffer.is_empty() {
                    Ok(None)
                } else {
                    Err(Error::Protocol("truncated Agent Run envelope".into()))
                };
            }
            match self.stream.next().await {
                Some(Ok(chunk)) => self.buffer.extend_from_slice(&chunk),
                Some(Err(error)) => {
                    return Err(Error::Protocol(format!("agent run body failed: {error}")));
                }
                None => self.done = true,
            }
        }
    }

    fn replay(mut self, envelopes: Vec<Bytes>) -> Body {
        let leftover = self.buffer.split().freeze();
        let stream = async_stream::stream! {
            for envelope in envelopes {
                yield Ok::<Bytes, axum::Error>(envelope);
            }
            if !leftover.is_empty() {
                yield Ok(leftover);
            }
            while let Some(chunk) = self.stream.next().await {
                yield chunk;
            }
        };
        Body::from_stream(stream)
    }
}

fn next_frame(buffer: &mut BytesMut) -> Result<Option<Bytes>> {
    if buffer.len() < 5 {
        return Ok(None);
    }
    let length = u32::from_be_bytes([buffer[1], buffer[2], buffer[3], buffer[4]]) as usize;
    let total = 5 + length;
    if buffer.len() < total {
        return Ok(None);
    }
    if length > 32 * 1024 * 1024 {
        return Err(Error::Protocol("Agent Run frame is too large".into()));
    }
    Ok(Some(buffer.split_to(total).freeze()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelopes_split_across_chunks_stay_intact() {
        let mut buffer = BytesMut::new();
        buffer.extend_from_slice(&[0, 0, 0, 0, 2, b'a']);
        assert!(next_frame(&mut buffer).unwrap().is_none());
        buffer.extend_from_slice(&[b'b', 0, 0, 0, 0, 1]);
        let first = next_frame(&mut buffer).unwrap().unwrap();
        assert_eq!(&first[..], &[0, 0, 0, 0, 2, b'a', b'b']);
        buffer.extend_from_slice(&[b'c']);
        let second = next_frame(&mut buffer).unwrap().unwrap();
        assert_eq!(&second[..], &[0, 0, 0, 0, 1, b'c']);
        assert!(buffer.is_empty());
    }
}
