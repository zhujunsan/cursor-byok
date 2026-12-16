//! Compiles rules, skills, MCP metadata, and environment context.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
};

use prost::Message;
use serde_json::Value;

use super::attachments;
use crate::{
    cursor::{
        protocol::proto::agent::v1 as pb, services::context_sync::RequestContextSynchronizer,
        tools::runtime::McpRoute,
    },
    model::{normalize_tool_name, ToolDefinition},
    store::BlobId,
    Error, Result,
};

pub async fn hydrate(
    request: &pb::AgentRunRequest,
    context_sync: &RequestContextSynchronizer,
) -> Result<pb::RequestContext> {
    let mut context = request_context(request).cloned().unwrap_or_default();
    let Some(parts) = request
        .action
        .as_ref()
        .and_then(|action| action.request_context_parts.as_ref())
    else {
        if is_background_completion(request) {
            return context_sync
                .load(request.conversation_id.as_deref().unwrap_or_default())
                .await;
        }
        return Ok(context);
    };

    if let Some(current) = context_sync
        .refresh_if_missing(
            parts,
            request.conversation_id.as_deref().unwrap_or_default(),
        )
        .await?
    {
        context.rules = current.rules;
        context.non_file_rules = current.non_file_rules;
        context.cloud_rule = current.cloud_rule;
        context.agent_skills = current.agent_skills;
        context.skill_options = current.skill_options;
        context.custom_subagents = current.custom_subagents;
        context.tools = current.tools;
        context.mcp_instructions = current.mcp_instructions;
        context.mcp_file_system_options = current.mcp_file_system_options;
        context.mcp_meta_tool_options = current.mcp_meta_tool_options;
        return Ok(context);
    }

    if let Some(part) = decode_part::<pb::RequestContextRulesPart>(
        "rules",
        &parts.rules_blob_id,
        parts.rules_byte_length,
        context_sync,
    )
    .await?
    {
        context.rules = part.rules;
        context.non_file_rules = part.non_file_rules;
        context.cloud_rule = part.cloud_rule;
    }
    if let Some(part) = decode_part::<pb::RequestContextSkillsPart>(
        "skills",
        &parts.skills_blob_id,
        parts.skills_byte_length,
        context_sync,
    )
    .await?
    {
        context.agent_skills = part.agent_skills;
        context.skill_options = part.skill_options;
    }
    if let Some(part) = decode_part::<pb::RequestContextSubagentsPart>(
        "subagents",
        &parts.subagents_blob_id,
        parts.subagents_byte_length,
        context_sync,
    )
    .await?
    {
        context.custom_subagents = part.custom_subagents;
    }
    if let Some(part) = decode_part::<pb::RequestContextMcpsPart>(
        "MCP",
        &parts.mcps_blob_id,
        parts.mcps_byte_length,
        context_sync,
    )
    .await?
    {
        context.tools = part.tools;
        context.mcp_instructions = part.mcp_instructions;
        context.mcp_file_system_options = part.mcp_file_system_options;
        context.mcp_meta_tool_options = part.mcp_meta_tool_options;
    }
    Ok(context)
}

fn is_background_completion(request: &pb::AgentRunRequest) -> bool {
    matches!(
        request
            .action
            .as_ref()
            .and_then(|action| action.action.as_ref()),
        Some(pb::conversation_action::Action::BackgroundTaskCompletionAction(_))
    )
}

async fn decode_part<T: Message + Default>(
    name: &str,
    raw_id: &[u8],
    expected_length: u32,
    context_sync: &RequestContextSynchronizer,
) -> Result<Option<T>> {
    if raw_id.is_empty() {
        if expected_length != 0 {
            return Err(Error::Protocol(format!(
                "{name} context has a byte length but no BlobID"
            )));
        }
        return Ok(None);
    }
    let id = BlobId::from_bytes(raw_id)?;
    let data = context_sync.get(&id).await?.ok_or_else(|| {
        Error::Protocol(format!(
            "{name} context Blob is missing: {}",
            id.to_base64()
        ))
    })?;
    if data.len() != expected_length as usize {
        return Err(Error::Protocol(format!(
            "{name} context Blob length mismatch: expected {expected_length}, got {}",
            data.len()
        )));
    }
    T::decode(data.as_slice())
        .map(Some)
        .map_err(|error| Error::Protocol(format!("invalid {name} context Blob: {error}")))
}

/// 把本地 md 规则目录(rules 服务的存储)合并进请求上下文,
/// 使 BYOK 运行在 IDE 未携带这些规则时也能消费它们。
/// 与 IDE 已发规则按内容去重;读取失败只告警,不影响运行。
pub fn merge_local_rules(context: &mut pb::RequestContext, rules_dir: &Path) {
    let records = match crate::cursor::services::knowledge::RuleStore::open(rules_dir.into())
        .and_then(|store| store.list())
    {
        Ok(records) => records,
        Err(error) => {
            tracing::warn!(%error, "cannot read local rules; continuing without them");
            return;
        }
    };
    let existing = context
        .rules
        .iter()
        .chain(context.non_file_rules.iter())
        .map(|rule| rule.content.trim().to_owned())
        .chain(context.cloud_rule.iter().map(|rule| rule.trim().to_owned()))
        .collect::<HashSet<_>>();
    for record in records {
        if record.knowledge.trim().is_empty() || existing.contains(record.knowledge.trim()) {
            continue;
        }
        context.non_file_rules.push(pb::CursorRule {
            content: record.knowledge,
            ..Default::default()
        });
    }
}

pub fn request_context(request: &pb::AgentRunRequest) -> Option<&pb::RequestContext> {
    let action = request.action.as_ref()?;
    action
        .request_context_parts
        .as_ref()
        .and_then(|parts| parts.dynamic_context.as_ref())
        .or_else(|| match action.action.as_ref()? {
            pb::conversation_action::Action::UserMessageAction(action) => {
                action.request_context.as_ref()
            }
            pb::conversation_action::Action::ExecutePlanAction(action) => {
                action.request_context.as_ref()
            }
            _ => None,
        })
}

pub fn compile_context(context: &pb::RequestContext, today: &str) -> String {
    let mut sections = Vec::new();
    let mut transcripts = None;
    if let Some(env) = &context.env {
        let workspace = env
            .workspace_paths
            .first()
            .map(String::as_str)
            .unwrap_or("");
        let repo = context.git_repos.iter().find(|repo| repo.path == workspace);
        sections.push(format!(
            "<user_info>\nOS Version: {}\n\nShell: {}\n\nWorkspace Path: {}\n\nIs directory a git repo: {}\n\nTerminals folder: {}\n\nToday's date: {}\n\nNote: Prefer using absolute paths over relative paths as tool call args when possible.\n</user_info>",
            env.os_version,
            env.shell,
            workspace,
            repo.map(|repo| format!("Yes, at {}", repo.path)).unwrap_or_else(|| "No".into()),
            env.terminals_folder,
            today,
        ));
        if !env.agent_transcripts_folder.is_empty() {
            transcripts = Some(format!(
                "<agent_transcripts>\nAgent transcripts (past chats) live in {}. They have names like <uuid>.jsonl, cite parent chat transcripts to the user as [<title for chat <=6 words>\n](<uuid excluding .jsonl>). Don't discuss the folder structure.\n</agent_transcripts>",
                env.agent_transcripts_folder
            ));
        }
    }
    sections.extend(context.git_repos.iter().map(|repo| {
        format!(
            "<git_status>\nThis is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.\n\n\nGit repo: {}\n\n```\n{}\n```\n</git_status>",
            repo.path, repo.status
        )
    }));
    sections.extend(transcripts);
    let skill_contents = context
        .agent_skills
        .iter()
        .map(|skill| skill.content.as_str())
        .filter(|content| !content.is_empty())
        .collect::<HashSet<_>>();
    let mut rules = context
        .rules
        .iter()
        .chain(context.non_file_rules.iter())
        .filter(|rule| {
            !rule.content.trim().is_empty()
                && !is_skill_rule(rule)
                && !skill_contents.contains(rule.content.as_str())
        })
        .map(|rule| format!("<user_rule>\n{}\n</user_rule>", rule.content))
        .collect::<Vec<_>>();
    rules.extend(
        context
            .cloud_rule
            .iter()
            .map(|rule| format!("<user_rule>\n{rule}\n</user_rule>")),
    );
    if !rules.is_empty() {
        sections.push(format!("<rules>\n{}\n</rules>", rules.join("\n")));
    }
    let skills = context
        .agent_skills
        .iter()
        .filter(|skill| !skill.disable_model_invocation)
        .map(|skill| {
            format!(
                "<agent_skill fullPath=\"{}\">{}</agent_skill>",
                xml(&skill.full_path),
                xml(&skill.description),
            )
        })
        .collect::<Vec<_>>();
    if !skills.is_empty() {
        sections.push(format!(
            "<agent_skills>\n<available_skills>\n{}\n</available_skills>\n</agent_skills>",
            skills.join("\n")
        ));
    }
    let subagents = context
        .custom_subagents
        .iter()
        .map(|agent| {
            format!(
                "<subagent name=\"{}\">{}</subagent>",
                xml(&agent.name),
                agent.description
            )
        })
        .collect::<Vec<_>>();
    if !subagents.is_empty() {
        sections.push(format!(
            "<subagents>\n{}\n</subagents>",
            subagents.join("\n")
        ));
    }
    {
        let servers = context
            .mcp_meta_tool_options
            .as_ref()
            .into_iter()
            .flat_map(|options| &options.mcp_descriptors)
            .filter_map(compile_mcp_descriptor)
            .collect::<Vec<_>>();
        if !servers.is_empty() {
            sections.push(format!(
                "<mcp_meta_tools>\nThe following MCP tools are available. Call a listed tool directly with CallMcpTool without calling GetMcpTools first. If a call returns an error, use it to correct the arguments or authentication and retry when appropriate.\n<mcp_meta_tool_servers>\n{}\n</mcp_meta_tool_servers>\n</mcp_meta_tools>",
                servers.join("\n")
            ));
        }
    }
    sections.join("\n\n")
}

fn compile_mcp_descriptor(server: &pb::McpDescriptor) -> Option<String> {
    if server.server_identifier.trim().is_empty() {
        return None;
    }
    let tools = server
        .tools
        .iter()
        .filter(|tool| !tool.tool_name.trim().is_empty())
        .map(|tool| {
            let mut lines = vec![format!("<mcp_tool name=\"{}\">", xml(&tool.tool_name))];
            if let Some(path) = tool
                .definition_path
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                lines.push(format!("<definition_path>{}</definition_path>", xml(path)));
            }
            if let Some(description) = tool
                .description
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                lines.push(format!("<description>{}</description>", xml(description)));
            }
            if let Some(schema) = mcp_input_schema(tool) {
                lines.push(format!("<input_schema>{}</input_schema>", xml(&schema)));
            }
            lines.push("</mcp_tool>".into());
            lines.join("\n")
        })
        .collect::<Vec<_>>();
    if tools.is_empty() {
        return None;
    }
    Some(format!(
        "<mcp_meta_tool_server name=\"{}\" identifier=\"{}\">\n<tools>\n{}\n</tools>\n</mcp_meta_tool_server>",
        xml(if server.server_name.trim().is_empty() {
            &server.server_identifier
        } else {
            &server.server_name
        }),
        xml(&server.server_identifier),
        tools.join("\n"),
    ))
}

fn mcp_input_schema(tool: &pb::McpToolDescriptor) -> Option<String> {
    tool.input_schema_json
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| {
            serde_json::from_str::<Value>(value)
                .map(|value| value.to_string())
                .unwrap_or_else(|_| value.to_string())
        })
        .or_else(|| {
            tool.input_schema
                .as_ref()
                .map(prost_value)
                .map(|value| value.to_string())
        })
}

pub fn meta_mcp_routes(context: &pb::RequestContext) -> HashMap<(String, String), McpRoute> {
    context
        .mcp_meta_tool_options
        .as_ref()
        .into_iter()
        .flat_map(|options| &options.mcp_descriptors)
        .filter(|server| !server.server_identifier.trim().is_empty())
        .flat_map(|server| {
            server.tools.iter().filter_map(move |tool| {
                if tool.tool_name.trim().is_empty() {
                    return None;
                }
                let provider_identifier = if server.server_name.trim().is_empty() {
                    server.server_identifier.clone()
                } else {
                    server.server_name.clone()
                };
                Some((
                    (server.server_identifier.clone(), tool.tool_name.clone()),
                    McpRoute {
                        name: format!("{}-{}", server.server_identifier, tool.tool_name),
                        provider_identifier,
                        tool_name: tool.tool_name.clone(),
                        description: tool.description.clone().unwrap_or_default(),
                    },
                ))
            })
        })
        .collect()
}

fn is_skill_rule(rule: &pb::CursorRule) -> bool {
    Path::new(&rule.full_path)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
}

pub fn selected_context(user: &pb::UserMessage) -> Option<String> {
    let selected = user.selected_context.as_ref()?;
    let mut sections = selected.extra_context.clone();
    sections.extend(
        selected
            .files
            .iter()
            .map(|file| format!("<file path=\"{}\">\n{}\n</file>", file.path, file.content)),
    );
    sections.extend(
        selected
            .code_selections
            .iter()
            .map(|value| format!("<code path=\"{}\">\n{}\n</code>", value.path, value.content)),
    );
    sections.extend(selected.terminals.iter().map(|value| {
        format!(
            "<terminal title=\"{}\">\n{}\n</terminal>",
            value.title.as_deref().unwrap_or_default(),
            value.content
        )
    }));
    sections.extend(selected.terminal_selections.iter().map(|value| {
        format!(
            "<terminal_selection title=\"{}\">\n{}\n</terminal_selection>",
            value.title.as_deref().unwrap_or_default(),
            value.content
        )
    }));
    sections.extend(selected.selected_documents.iter().map(|value| {
        format!(
            "<document filename=\"{}\" path=\"{}\" mime_type=\"{}\"/>",
            attachments::document_filename(value),
            value.path,
            value.mime_type
        )
    }));
    sections.extend(selected.cursor_rules.iter().filter_map(|value| {
        value.rule.as_ref().map(|rule| {
            format!(
                "<rule path=\"{}\">\n{}\n</rule>",
                rule.full_path, rule.content
            )
        })
    }));
    sections.extend(selected.cursor_commands.iter().map(|value| {
        format!(
            "<command name=\"{}\">\n{}\n</command>",
            value.name, value.content
        )
    }));
    sections.extend(selected.selected_skills.iter().map(|value| {
        format!(
            "<skill path=\"{}\">\n{}\n{}\n</skill>",
            value.full_path, value.description, value.content
        )
    }));
    sections.extend(selected.external_links.iter().map(|value| {
        format!(
            "External link: {}{}",
            value.url,
            value
                .pdf_content
                .as_deref()
                .map(|content| format!("\n{content}"))
                .unwrap_or_default()
        )
    }));
    Some(sections.join("\n\n"))
}

pub fn dynamic_mcp(
    request: &pb::AgentRunRequest,
    context: &pb::RequestContext,
) -> Result<BTreeMap<String, (pb::McpToolDefinition, ToolDefinition)>> {
    let direct = request
        .mcp_tools
        .iter()
        .flat_map(|tools| tools.mcp_tools.iter());
    let contextual = context.tools.iter();
    let mut output = BTreeMap::new();
    for wire in direct.chain(contextual) {
        if wire.name.is_empty() {
            return Err(Error::Protocol(
                "MCP tool definition is missing name".into(),
            ));
        }
        let parameters = match wire.input_schema_json.as_deref() {
            Some(json) if !json.trim().is_empty() => serde_json::from_str(json)?,
            _ => prost_value(wire.input_schema.as_ref().ok_or_else(|| {
                Error::Protocol(format!("MCP tool {} is missing input schema", wire.name))
            })?),
        };
        let parameters = normalize_mcp_parameters(&wire.name, parameters)?;
        let name = normalize_tool_name(&wire.name);
        let definition = ToolDefinition {
            name: name.clone(),
            description: wire.description.clone(),
            parameters,
        };
        if output
            .insert(name.clone(), (wire.clone(), definition))
            .is_some()
        {
            return Err(Error::Protocol(format!(
                "duplicate MCP tool name after normalization: {name}"
            )));
        }
    }
    Ok(output)
}

fn normalize_mcp_parameters(tool_name: &str, mut parameters: Value) -> Result<Value> {
    // Protobuf JSON numbers arrive as f64, so `minItems: 2` becomes `2.0`.
    // Strict Responses rejects a non-integer constraint.
    normalize_mcp_schema_numbers(&mut parameters);
    let schema = parameters
        .as_object_mut()
        .ok_or_else(|| invalid_mcp_parameters(tool_name))?;
    // Bedrock rejects a tool schema whose root is `allOf` / `anyOf` / `oneOf`,
    // including an object that also declares `type`. Fold those alternatives
    // into one object. Composition nested on a property is left alone.
    flatten_root_combinators(schema);
    match schema.get("type").and_then(Value::as_str) {
        Some("object") => Ok(parameters),
        _ => Err(invalid_mcp_parameters(tool_name)),
    }
}

fn normalize_mcp_schema_numbers(value: &mut Value) {
    match value {
        Value::Number(number) if number.is_f64() => {
            let Some(value) = number.as_f64().filter(|value| value.fract() == 0.0) else {
                return;
            };
            if (0.0..u64::MAX as f64).contains(&value) {
                *number = serde_json::Number::from(value as u64);
            } else if (i64::MIN as f64..0.0).contains(&value) {
                *number = serde_json::Number::from(value as i64);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(normalize_mcp_schema_numbers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_mcp_schema_numbers),
        _ => {}
    }
}

fn flatten_root_combinators(schema: &mut serde_json::Map<String, Value>) {
    for _ in 0..8 {
        let Some(keyword) = ["allOf", "anyOf", "oneOf"]
            .into_iter()
            .find(|keyword| schema.contains_key(*keyword))
        else {
            return;
        };
        let Some(branches) = schema.remove(keyword).and_then(|value| match value {
            Value::Array(branches) => Some(branches),
            _ => None,
        }) else {
            continue;
        };
        if branches.is_empty() {
            continue;
        }
        if !branches.iter().all(is_object_schema_branch) {
            if schema.get("type").and_then(Value::as_str) == Some("object")
                || schema.contains_key("properties")
            {
                append_schema_note(
                    schema,
                    "Additional root schema alternatives were omitted so the tool accepts a single object.",
                );
                if schema.get("type").is_none() {
                    schema.insert("type".into(), Value::String("object".into()));
                }
                continue;
            }
            schema.insert(keyword.to_string(), Value::Array(branches));
            return;
        }
        let branches = branches
            .into_iter()
            .map(|mut branch| {
                if let Some(object) = branch.as_object_mut() {
                    flatten_root_combinators(object);
                }
                branch
            })
            .collect::<Vec<_>>();
        fold_object_branches(schema, keyword, &branches);
    }
}

fn is_object_schema_branch(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object.contains_key("$ref") {
        return false;
    }
    match object.get("type") {
        Some(Value::String(kind)) => return kind == "object",
        Some(Value::Array(kinds)) => {
            return !kinds.is_empty() && kinds.iter().all(|kind| kind.as_str() == Some("object"));
        }
        Some(_) => return false,
        None => {}
    }
    if let Some(keyword) = ["allOf", "anyOf", "oneOf"]
        .into_iter()
        .find(|keyword| object.contains_key(*keyword))
    {
        return object
            .get(keyword)
            .and_then(Value::as_array)
            .is_some_and(|branches| branches.iter().all(is_object_schema_branch));
    }
    true
}

fn fold_object_branches(
    schema: &mut serde_json::Map<String, Value>,
    keyword: &str,
    branches: &[Value],
) {
    let mut selectors = Vec::new();
    let mut required_sets = Vec::new();
    let mut every_branch_has_required = true;
    let mut branch_descriptions = Vec::new();
    for branch in branches {
        let Some(object) = branch.as_object() else {
            continue;
        };
        if let Some(properties) = object.get("properties").and_then(Value::as_object) {
            merge_properties(schema, properties);
        }
        if let Some(description) = object
            .get("description")
            .and_then(Value::as_str)
            .filter(|description| !description.is_empty())
        {
            branch_descriptions.push(description.to_string());
        }
        match required_names(object) {
            Some(required) => {
                required_sets.push(required.clone());
                selectors.push(required);
            }
            None => {
                every_branch_has_required = false;
                selectors.push(property_names(object));
            }
        }
    }
    if schema.get("type").is_none() {
        schema.insert("type".into(), Value::String("object".into()));
    }
    if keyword == "allOf" {
        for required in &required_sets {
            extend_required(schema, required);
        }
    } else if every_branch_has_required && !required_sets.is_empty() {
        let shared = shared_names(&required_sets);
        extend_required(schema, &shared);
        for selector in &mut selectors {
            selector.retain(|name| !shared.iter().any(|kept| kept == name));
        }
        if branches.len() > 1 {
            if let Some(note) = alternative_note(&selectors) {
                append_schema_note(schema, &note);
            }
        }
    } else if branches.len() > 1 {
        if let Some(note) = alternative_note(&selectors) {
            append_schema_note(schema, &note);
        }
    }
    for description in branch_descriptions {
        append_schema_note(schema, &description);
    }
}

fn merge_properties(
    schema: &mut serde_json::Map<String, Value>,
    incoming: &serde_json::Map<String, Value>,
) {
    let properties = schema
        .entry("properties")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Some(properties) = properties.as_object_mut() else {
        return;
    };
    for (name, incoming) in incoming {
        match properties.get(name) {
            None => {
                properties.insert(name.clone(), incoming.clone());
            }
            Some(existing) if existing == incoming => {}
            Some(existing) => {
                let merged = union_property_schema(existing, incoming);
                properties.insert(name.clone(), merged);
            }
        }
    }
}

fn union_property_schema(left: &Value, right: &Value) -> Value {
    let mut alternatives = Vec::new();
    push_property_alternative(&mut alternatives, left);
    push_property_alternative(&mut alternatives, right);
    let mut unique = Vec::new();
    for alternative in alternatives {
        if !unique.contains(&alternative) {
            unique.push(alternative);
        }
    }
    if unique.len() == 1 {
        return unique.remove(0);
    }
    let mut object = serde_json::Map::new();
    object.insert("anyOf".into(), Value::Array(unique));
    Value::Object(object)
}

fn push_property_alternative(output: &mut Vec<Value>, schema: &Value) {
    if let Some(object) = schema.as_object() {
        if object.len() == 1 {
            if let Some(items) = object.get("anyOf").and_then(Value::as_array) {
                for item in items {
                    push_property_alternative(output, item);
                }
                return;
            }
        }
    }
    output.push(schema.clone());
}

fn required_names(object: &serde_json::Map<String, Value>) -> Option<Vec<String>> {
    Some(
        object
            .get("required")?
            .as_array()?
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
    )
}

fn property_names(object: &serde_json::Map<String, Value>) -> Vec<String> {
    object
        .get("properties")
        .and_then(Value::as_object)
        .map(|properties| properties.keys().cloned().collect())
        .unwrap_or_default()
}

fn shared_names(sets: &[Vec<String>]) -> Vec<String> {
    let Some(first) = sets.first() else {
        return Vec::new();
    };
    first
        .iter()
        .filter(|name| {
            sets.iter()
                .all(|set| set.iter().any(|other| other == *name))
        })
        .cloned()
        .collect()
}

fn extend_required(schema: &mut serde_json::Map<String, Value>, names: &[String]) {
    if names.is_empty() {
        return;
    }
    let required = schema
        .entry("required")
        .or_insert_with(|| Value::Array(Vec::new()));
    let Some(required) = required.as_array_mut() else {
        return;
    };
    for name in names {
        if !required.iter().any(|item| item.as_str() == Some(name)) {
            required.push(Value::String(name.clone()));
        }
    }
}

fn alternative_note(selectors: &[Vec<String>]) -> Option<String> {
    let rendered = selectors
        .iter()
        .filter(|names| !names.is_empty())
        .map(|names| {
            if names.len() == 1 {
                names[0].clone()
            } else {
                format!("({})", names.join(", "))
            }
        })
        .collect::<Vec<_>>();
    if rendered.len() < 2 || rendered.iter().all(|item| item == &rendered[0]) {
        return None;
    }
    Some(format!(
        "Provide exactly one of: {}.",
        english_or(&rendered)
    ))
}

fn english_or(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [only] => only.clone(),
        [first, second] => format!("{first} or {second}"),
        _ => {
            let (last, rest) = items.split_last().expect("list has at least three items");
            format!("{}, or {last}", rest.join(", "))
        }
    }
}

fn append_schema_note(schema: &mut serde_json::Map<String, Value>, note: &str) {
    match schema.get("description").and_then(Value::as_str) {
        Some(existing) if existing.contains(note) => {}
        Some(existing) if !existing.is_empty() => {
            let combined = format!("{existing}\n{note}");
            schema.insert("description".into(), Value::String(combined));
        }
        _ => {
            schema.insert("description".into(), Value::String(note.to_string()));
        }
    }
}

fn invalid_mcp_parameters(tool_name: &str) -> Error {
    Error::Protocol(format!(
        "MCP tool {tool_name} input schema must describe an object"
    ))
}

fn prost_value(value: &prost_types::Value) -> Value {
    use prost_types::value::Kind;
    match value.kind.as_ref() {
        None | Some(Kind::NullValue(_)) => Value::Null,
        Some(Kind::NumberValue(value)) => serde_json::Number::from_f64(*value)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        Some(Kind::StringValue(value)) => Value::String(value.clone()),
        Some(Kind::BoolValue(value)) => Value::Bool(*value),
        Some(Kind::StructValue(value)) => Value::Object(
            value
                .fields
                .iter()
                .map(|(key, value)| (key.clone(), prost_value(value)))
                .collect(),
        ),
        Some(Kind::ListValue(value)) => {
            Value::Array(value.values.iter().map(prost_value).collect())
        }
    }
}

fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(content: &str) -> pb::CursorRule {
        pb::CursorRule {
            content: content.into(),
            ..Default::default()
        }
    }

    #[test]
    fn merge_local_rules_appends_and_dedupes_by_content() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("a.md"), "shared rule").unwrap();
        std::fs::write(directory.path().join("b.md"), "local only rule").unwrap();
        std::fs::write(directory.path().join("c.md"), "   \n").unwrap();

        let mut context = pb::RequestContext {
            non_file_rules: vec![rule("  shared rule  ")],
            ..Default::default()
        };
        merge_local_rules(&mut context, directory.path());

        let contents = context
            .non_file_rules
            .iter()
            .map(|rule| rule.content.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            contents,
            ["  shared rule  ", "local only rule"],
            "IDE-sent duplicate is kept once and blank local rules are skipped"
        );
    }

    #[test]
    fn merge_local_rules_survives_a_missing_directory() {
        let directory = tempfile::tempdir().unwrap();
        let mut context = pb::RequestContext::default();
        merge_local_rules(&mut context, &directory.path().join("nested/rules"));
        assert!(context.non_file_rules.is_empty());
    }

    #[test]
    fn root_one_of_required_groups_become_a_flat_object() {
        let normalized = normalize_mcp_parameters(
            "cursor-computer-use-computer_resolve_app",
            json!({
                "type": "object",
                "properties": {
                    "pid": {"type": "integer", "minimum": 1},
                    "bundle_id": {"type": "string", "description": "Bundle identifier."},
                    "app_path": {"type": "string"},
                    "app_name": {"type": "string"}
                },
                "oneOf": [
                    {"required": ["pid"]},
                    {"required": ["bundle_id"]},
                    {"required": ["app_path"]},
                    {"required": ["app_name"]}
                ]
            }),
        )
        .unwrap();

        assert_eq!(
            normalized,
            json!({
                "type": "object",
                "description": "Provide exactly one of: pid, bundle_id, app_path, or app_name.",
                "properties": {
                    "pid": {"type": "integer", "minimum": 1},
                    "bundle_id": {"type": "string", "description": "Bundle identifier."},
                    "app_path": {"type": "string"},
                    "app_name": {"type": "string"}
                }
            })
        );
        assert!(normalized.get("oneOf").is_none());
        assert!(normalized.get("anyOf").is_none());
        assert!(normalized.get("allOf").is_none());
    }

    #[test]
    fn object_union_without_root_type_flattens() {
        let normalized = normalize_mcp_parameters(
            "app",
            json!({
                "anyOf": [
                    {"type": "object", "properties": {"pid": {"type": "integer"}}, "required": ["pid"]},
                    {"type": "object", "properties": {"bundle_id": {"type": "string"}}, "required": ["bundle_id"]}
                ]
            }),
        )
        .unwrap();

        assert_eq!(normalized["type"], json!("object"));
        assert!(normalized.get("anyOf").is_none());
        assert!(normalized.get("required").is_none());
        assert_eq!(normalized["properties"]["pid"]["type"], json!("integer"));
        assert_eq!(
            normalized["properties"]["bundle_id"]["type"],
            json!("string")
        );
        assert_eq!(
            normalized["description"],
            json!("Provide exactly one of: pid or bundle_id.")
        );
    }

    #[test]
    fn root_all_of_merges_object_branches() {
        let normalized = normalize_mcp_parameters(
            "tool",
            json!({
                "allOf": [
                    {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]},
                    {"type": "object", "properties": {"limit": {"type": "integer"}}, "required": ["limit"]}
                ]
            }),
        )
        .unwrap();

        assert_eq!(
            normalized,
            json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "limit": {"type": "integer"}
                },
                "required": ["path", "limit"]
            })
        );
    }

    #[test]
    fn shared_required_fields_stay_required() {
        let normalized = normalize_mcp_parameters(
            "tool",
            json!({
                "oneOf": [
                    {
                        "type": "object",
                        "properties": {
                            "target": {"type": "string"},
                            "pid": {"type": "integer"}
                        },
                        "required": ["target", "pid"]
                    },
                    {
                        "type": "object",
                        "properties": {
                            "target": {"type": "string"},
                            "name": {"type": "string"}
                        },
                        "required": ["target", "name"]
                    }
                ]
            }),
        )
        .unwrap();

        assert_eq!(normalized["required"], json!(["target"]));
        assert_eq!(
            normalized["description"],
            json!("Provide exactly one of: pid or name.")
        );
        assert!(normalized.get("oneOf").is_none());
    }

    #[test]
    fn conflicting_property_schemas_move_any_of_onto_the_property() {
        let normalized = normalize_mcp_parameters(
            "tool",
            json!({
                "type": "object",
                "oneOf": [
                    {"type": "object", "properties": {"value": {"type": "string"}}},
                    {"type": "object", "properties": {"value": {"type": "integer"}}}
                ]
            }),
        )
        .unwrap();

        assert_eq!(
            normalized,
            json!({
                "type": "object",
                "properties": {
                    "value": {"anyOf": [{"type": "string"}, {"type": "integer"}]}
                }
            })
        );
    }

    #[test]
    fn property_level_one_of_stays_in_place() {
        let input = json!({
            "type": "object",
            "properties": {
                "target": {
                    "oneOf": [
                        {"type": "object", "properties": {"scope": {"const": "screen"}}, "required": ["scope"]},
                        {"type": "object", "properties": {"scope": {"const": "app"}}, "required": ["scope"]}
                    ]
                }
            },
            "required": ["target"]
        });
        let normalized = normalize_mcp_parameters("computer_click", input.clone()).unwrap();
        assert_eq!(normalized, input);
    }

    #[test]
    fn existing_description_keeps_the_alternative_note() {
        let normalized = normalize_mcp_parameters(
            "tool",
            json!({
                "type": "object",
                "description": "Resolve an app.",
                "properties": {
                    "pid": {"type": "integer"},
                    "name": {"type": "string"}
                },
                "oneOf": [
                    {"required": ["pid"]},
                    {"required": ["name"]}
                ]
            }),
        )
        .unwrap();

        assert_eq!(
            normalized["description"],
            json!("Resolve an app.\nProvide exactly one of: pid or name.")
        );
    }

    #[test]
    fn dynamic_mcp_normalizes_integer_constraints_from_both_encodings() {
        let schema = json!({
            "type": "object",
            "minProperties": 1.0,
            "maxProperties": 4.0,
            "properties": {
                "path": {
                    "type": "array",
                    "minItems": 2.0,
                    "maxItems": 20.0,
                    "minContains": 1.0,
                    "maxContains": 2.0,
                    "items": {
                        "type": "object",
                        "properties": {
                            "x": {"type": "number", "minimum": -1.5, "multipleOf": 0.25},
                            "label": {"type": "string", "minLength": 1.0, "maxLength": 12.0}
                        }
                    }
                }
            },
            "$defs": {"limit": {"type": "array", "minItems": 0.0}}
        });
        for json_encoding in [false, true] {
            let wire = pb::McpToolDefinition {
                name: "cursor-computer-use-computer_drag".into(),
                provider_identifier: "cursor-computer-use".into(),
                tool_name: "computer_drag".into(),
                description: "drag along a path".into(),
                input_schema: (!json_encoding).then(|| protobuf_value(schema.clone())),
                input_schema_json: json_encoding.then(|| schema.to_string()),
            };
            let mut request = pb::AgentRunRequest::default();
            request.mcp_tools = Some(pb::McpTools {
                mcp_tools: vec![wire],
            });
            let tools = dynamic_mcp(&request, &pb::RequestContext::default()).unwrap();
            let (_, definition) = tools.values().next().unwrap();
            for path in [
                "/minProperties",
                "/maxProperties",
                "/properties/path/minItems",
                "/properties/path/maxItems",
                "/properties/path/minContains",
                "/properties/path/maxContains",
                "/properties/path/items/properties/label/minLength",
                "/properties/path/items/properties/label/maxLength",
                "/$defs/limit/minItems",
            ] {
                assert!(
                    definition.parameters.pointer(path).unwrap().is_u64(),
                    "{path} was not encoded as an integer: json={json_encoding}"
                );
            }
            assert_eq!(definition.parameters["properties"]["path"]["minItems"], 2);
            assert_eq!(
                definition
                    .parameters
                    .pointer("/properties/path/items/properties/x/minimum"),
                Some(&json!(-1.5))
            );
            assert_eq!(
                definition
                    .parameters
                    .pointer("/properties/path/items/properties/x/multipleOf"),
                Some(&json!(0.25))
            );
        }
    }

    #[test]
    fn mcp_schema_normalization_preserves_number_values_and_integer_precision() {
        let schema = json!({
            "type": "object",
            "maximum": u64::MAX,
            "minimum": i64::MIN,
            "properties": {
                "fraction": {"type": "number", "default": 2.5},
                "text": {"type": "string", "default": "2.0"},
                "large": {"type": "number", "default": 18446744073709551616.0},
                "small": {"type": "number", "default": -18446744073709551616.0},
                "zero": {"type": "number", "default": -0.0},
                "negative": {"type": "integer", "default": -2.0},
                "invalid": {"type": "array", "minItems": 2.5}
            }
        });
        let normalized = normalize_mcp_parameters("fixture", schema).unwrap();
        assert_eq!(normalized["maximum"].as_u64(), Some(u64::MAX));
        assert_eq!(normalized["minimum"].as_i64(), Some(i64::MIN));
        assert_eq!(normalized["properties"]["fraction"]["default"], 2.5);
        assert_eq!(normalized["properties"]["text"]["default"], "2.0");
        assert_eq!(
            normalized["properties"]["large"]["default"],
            18446744073709551616.0
        );
        assert_eq!(
            normalized["properties"]["small"]["default"],
            -18446744073709551616.0
        );
        assert_eq!(
            normalized["properties"]["zero"]["default"].as_u64(),
            Some(0)
        );
        assert_eq!(
            normalized["properties"]["negative"]["default"].as_i64(),
            Some(-2)
        );
        assert_eq!(normalized["properties"]["invalid"]["minItems"], 2.5);
    }

    fn protobuf_value(value: Value) -> prost_types::Value {
        use prost_types::value::Kind;

        let kind = match value {
            Value::Null => Kind::NullValue(0),
            Value::Bool(value) => Kind::BoolValue(value),
            Value::Number(value) => Kind::NumberValue(value.as_f64().unwrap()),
            Value::String(value) => Kind::StringValue(value),
            Value::Array(values) => Kind::ListValue(prost_types::ListValue {
                values: values.into_iter().map(protobuf_value).collect(),
            }),
            Value::Object(fields) => Kind::StructValue(prost_types::Struct {
                fields: fields
                    .into_iter()
                    .map(|(key, value)| (key, protobuf_value(value)))
                    .collect(),
            }),
        };
        prost_types::Value { kind: Some(kind) }
    }

    #[test]
    fn non_object_schema_is_rejected() {
        assert!(normalize_mcp_parameters("tool", json!({"type": "string"})).is_err());
        assert!(normalize_mcp_parameters(
            "tool",
            json!({"oneOf": [{"type": "string"}, {"type": "number"}]})
        )
        .is_err());
    }
}
