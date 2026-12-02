import { execFileSync } from "node:child_process";

function readOptions(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error(`invalid argument near ${name ?? "end of command"}`);
    }
    options.set(name.slice(2), value);
  }
  return options;
}

function required(options, name) {
  const value = options.get(name)?.trim();
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function previousTag(version) {
  const current = `v${version.replace(/^v/, "")}`;
  const tags = git(["tag", "--list", "v*", "--sort=-v:refname", "--merged", "HEAD"])
    .split("\n")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return tags.find((tag) => tag !== current) ?? "";
}

function titleOf(subject) {
  return subject.replace(/^release:\s+v\S+\s+/, "").trim();
}

function releaseNotes(version, from) {
  const previous = from || previousTag(version);
  const range = previous ? `${previous}..HEAD` : "HEAD";
  const raw = git(["log", "--reverse", `--format=%x1e%s%n%b`, range]);
  const blocks = raw
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject, ...rest] = entry.split("\n");
      const title = titleOf(subject);
      const body = rest.join("\n").trim();
      if (!title && !body) return "";
      if (!body) return `- ${title}`;
      const indented = body
        .split("\n")
        .map((line) => (line ? `  ${line}` : ""))
        .join("\n");
      return `- ${title}\n\n${indented}`;
    })
    .filter(Boolean);
  return blocks.join("\n") || `Cursor BYOK v${version.replace(/^v/, "")}`;
}

const options = readOptions(process.argv.slice(2));
const version = required(options, "version");
process.stdout.write(`${releaseNotes(version, options.get("from")?.trim() ?? "")}\n`);
