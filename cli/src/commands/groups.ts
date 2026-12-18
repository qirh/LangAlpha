import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { CliError, Exit } from "../errors.js";
import { p } from "../http.js";
import { printable, print } from "../output.js";
import type { Parsed } from "../args.js";
import { type Command, command } from "./command.js";

interface Chats {
  text: string;
}

interface Found {
  file_id: string;
  name: string;
  size: number;
  path: string;
}

interface Saved {
  name: string;
  path: string;
  size: number;
}

/** A message number as an agent copies it from a read: `#41` or `41`. The
 *  server words any refusal, so what is not a number goes through as typed. */
function number(value: string | undefined): string | undefined {
  return value?.trim().replace(/^#/, "");
}

/** `--grep -i TEXT`, as grep itself takes it: this search ignores case
 *  already, so the `-i` is dropped and the word after it is the text. */
function grepHabit(parsed: Parsed): Parsed {
  if (parsed.values.get("grep") !== "-i" || parsed.operands.length === 0) return parsed;
  // The text comes after the chat, unless the second word is the chat.
  const [first, second] = parsed.operands;
  const at = second === undefined || /^group:/i.test(second) ? 0 : 1;
  return {
    operands: parsed.operands.filter((_, i) => i !== at),
    values: new Map(parsed.values).set("grep", at === 0 ? first! : second!),
  };
}

/** A name that stays one path component, whatever the server sent. */
function plainName(name: string): string {
  const last = basename(name.replaceAll("\\", "/"));
  const clean = last.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, "");
  if (clean === "" || clean === "." || clean === "..") throw new CliError(`${JSON.stringify(name)} is not a name to save a file under`, Exit.error);
  return clean;
}

/** The real path of the deepest part of `path` that exists, so a link in a
 *  folder cannot lead a write out of the target. */
function realOf(path: string): string {
  let dir = path;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return realpathSync(dir);
}

/** Where a file goes, inside `base`: a path that leaves it, by `..`, an
 *  absolute path or a link in a folder, is refused. */
function inside(base: string, target: string): string {
  const root = resolve(base);
  const out = resolve(root, target);
  if (isAbsolute(target) || (out !== root && !out.startsWith(root + sep))) {
    throw new CliError(`${printable(JSON.stringify(target))} leaves the target folder`, Exit.error);
  }
  const real = realOf(dirname(out));
  const realRoot = realOf(root);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    throw new CliError(`${printable(JSON.stringify(target))} leaves the target folder through a link`, Exit.error);
  }
  return out;
}

function sameSize(path: string, size: number): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st !== undefined && st.isFile() && st.size === size;
}

/** The bytes go to a sibling first and are renamed into place, so an
 *  interrupted download leaves no half file under the real name. */
function save(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.la-part`);
  try {
    writeFileSync(tmp, bytes, { flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export const groups: Command[] = [
  command({
    words: ["groups", "list"],
    summary: "list the group chats you were called in, with who writes in each; works only from a bot's conversation",
    async run({ api, json }) {
      const res = await api.json<Chats>("GET", "/api/v1/group-chats");
      print(json, res, () => res.text);
    },
  }),
  command({
    words: ["groups", "read"],
    summary:
      "read messages of a group chat, or of every one you were called in; <chat> is group:<handle> or <handle>, with #<number> for one message and its comments. Filters combine",
    operands: ["chat?"],
    prepare: grepHabit,
    flags: {
      from: { type: "string", value: "WHO", help: "only this writer: a name, an id, @handle, or me" },
      grep: { type: "string", value: "TEXT", help: "only messages with this text, any case; a|b finds either (plain text, not a pattern)" },
      context: { type: "int", short: "C", value: "N", help: "also N messages either side of each match (max 20)" },
      since: { type: "string", value: "WHEN", help: "from then: today, yesterday, 2h, 3d, 2026-12-15 or 2026-12-15T09:30 (the user's zone)" },
      until: { type: "string", value: "WHEN", help: "up to then, written like --since; a day is included" },
      after: { type: "string", value: "N", help: "only messages numbered above N; needs a chat" },
      before: { type: "string", value: "N", help: "only messages numbered below N; needs a chat" },
      around: { type: "string", value: "N", help: "message N and its neighbours; needs a chat" },
      files: { type: "bool", help: "only messages with files; fetch them with groups get" },
      limit: { type: "int", value: "N", help: "the newest N messages (default 30, max 200)" },
    },
    async run({ api, args, json }) {
      const query = {
        chat: args.opt("chat"),
        from: args.str("from"),
        grep: args.str("grep"),
        context: args.int("context"),
        since: args.str("since"),
        until: args.str("until"),
        after: number(args.str("after")),
        before: number(args.str("before")),
        around: number(args.str("around")),
        files: args.has("files") ? true : undefined,
        limit: args.int("limit"),
      };
      const res = await api.json<Chats>("GET", "/api/v1/group-chats/messages", { query });
      print(json, res, () => res.text);
    },
  }),
  command({
    words: ["groups", "get"],
    summary:
      "download the files of one group chat message, <chat>#<number>, and print each one's path",
    operands: ["message"],
    flags: {
      to: { type: "string", value: "DIR", help: "save them in this folder, under their own names (else in work/uploads here)" },
    },
    async run({ api, args, json }) {
      const message = args.op("message");
      const to = args.str("to");
      const { files } = await api.json<{ files: Found[] }>("GET", "/api/v1/group-chats/files", { query: { message } });
      const saved: Saved[] = [];
      const failed: string[] = [];
      const named = new Set<string>();
      for (const f of files) {
        try {
          // The server's path is one file's alone, so a file there at its size
          // is that file. A name in --to is not: it is always fetched, and a
          // second file of the same name keeps the name of its own path.
          let target = inside(to ?? process.cwd(), to === undefined ? f.path : plainName(f.name));
          if (to !== undefined && named.has(target)) target = inside(to, plainName(basename(f.path)));
          named.add(target);
          if (to !== undefined || !sameSize(target, f.size)) save(target, await api.bytes("GET", p`/api/v1/group-chats/files/${f.file_id}/content`));
          saved.push({ name: f.name, path: target, size: f.size });
        } catch (e) {
          failed.push(`${printable(f.name)} (${printable(e instanceof Error ? e.message : String(e))})`);
        }
      }
      if (json) print(true, saved, () => "");
      else if (files.length === 0) print(false, null, () => `${message} has no files`);
      else for (const s of saved) print(false, null, () => `${printable(s.name)}: ${printable(s.path)}`);
      if (failed.length) throw new CliError(`Could not download: ${failed.join("; ")}`, Exit.error);
    },
  }),
];
