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

const sections = [
  ["feature", "### ✨ 新增"],
  ["change", "### 🔧 调整"],
  ["fix", "### 🐛 修复"],
  ["note", "### 📌 升级时注意"],
];

const prefixes = [
  [/^(?:新功能|feat|feature)\s*[:：]\s*/i, "feature"],
  [/^(?:变更|change|refactor|perf)\s*[:：]\s*/i, "change"],
  [/^(?:修复|fix|bug)\s*[:：]\s*/i, "fix"],
  [/^(?:注意|note|chore|build|ci|docs|test)\s*[:：]\s*/i, "note"],
];

function classify(subject) {
  const title = subject.replace(/^release:\s+v\S+\s+/, "").trim();
  const fromRelease = title !== subject.trim();
  for (const [pattern, section] of prefixes) {
    if (pattern.test(title)) {
      return { section, title: title.replace(pattern, "").trim() };
    }
  }
  return { section: fromRelease ? "feature" : "change", title };
}

function item(title, body) {
  if (!body) return `- ${title}`;
  const indented = body
    .split("\n")
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
  return `- ${title}\n\n${indented}`;
}

function releaseNotes(version, from) {
  const previous = from || previousTag(version);
  const range = previous ? `${previous}..HEAD` : "HEAD";
  const raw = git(["log", "--reverse", `--format=%x1e%s%n%b`, range]);
  const grouped = new Map(sections.map(([id]) => [id, []]));
  for (const entry of raw.split("\x1e")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [subject, ...rest] = trimmed.split("\n");
    const { section, title } = classify(subject);
    const body = rest.join("\n").trim();
    if (!title && !body) continue;
    grouped.get(section).push(item(title || body, title ? body : ""));
  }
  const notes = sections
    .map(([id, heading]) => {
      const entries = grouped.get(id);
      return entries.length ? `${heading}\n\n${entries.join("\n")}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
  return notes || `Cursor BYOK v${version.replace(/^v/, "")}`;
}

const options = readOptions(process.argv.slice(2));
const version = required(options, "version");
process.stdout.write(`${releaseNotes(version, options.get("from")?.trim() ?? "")}\n`);
