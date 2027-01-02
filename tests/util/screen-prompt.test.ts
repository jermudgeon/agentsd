import { describe, expect, it, vi } from "vitest";
import { pressOne, readScreen, screenAsksFor } from "../../src/util/screen-prompt";

const COMMAND = `ls /tmp | head -3
echo "line two with some longer text so that it has to wrap when it is displayed there"
for i in 1 2 3; do
  echo "number $i"
done`;
const RULE = "─".repeat(120);
const EDGE = "╌".repeat(120);

// As Claude Code 2.1.358 draws it.
const SCREEN = `⏺ Agent(Trigger a longer permission prompt) Haiku 5.5
  ⎿  Backgrounded agent (↓ to manage · ctrl+o to expand)

${RULE}
 Bash command · from the general-purpose agent                                         ctrl+x r to report unwanted prompt
 Run the permission prompt test command

${EDGE}
 │ ls /tmp | head -3
 │ echo "line two with some longer text so that it has to wrap when it is
 │  displayed there"
 │ for i in 1 2 3; do
 │   echo "number $i"
 │ done
${EDGE}

 │ Hook PreToolUse:Bash requires confirmation for this command:
 │ Reads outside ~/Code: /tmp [settings]
 settings.json to update hooks

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel`;

describe("screenAsksFor", () => {
  it("recognises the prompt for the command, wrapped lines included", () => {
    expect(screenAsksFor(SCREEN, COMMAND)).toBe(true);
    expect(screenAsksFor(`${SCREEN}\n\n`, COMMAND)).toBe(true);
    expect(screenAsksFor(SCREEN.replace(" ❯ 1. Yes\n   2. No", "   1. Yes\n ❯ 2. No"), COMMAND)).toBe(true);
  });

  describe("a command of one line, which has no bar beside it", () => {
    const start = SCREEN.indexOf(EDGE) + EDGE.length + 1;
    const end = SCREEN.indexOf(EDGE, start);
    const oneLine = (shown: string) => SCREEN.slice(0, start) + shown + SCREEN.slice(end);

    it("is recognised, wrapped or not", () => {
      expect(screenAsksFor(oneLine(' ls /tmp | head -3; echo "test"\n'), 'ls /tmp | head -3; echo "test"')).toBe(true);
      expect(screenAsksFor(oneLine(" make one\n two\n"), "make one two")).toBe(true);
    });

    it("is rejected when it differs or is shortened", () => {
      expect(screenAsksFor(oneLine(" make one\n"), "make one two")).toBe(false);
      expect(screenAsksFor(oneLine(" make one …\n"), "make one two")).toBe(false);
      expect(screenAsksFor(oneLine("make one\n"), "make one")).toBe(false);
    });
  });

  it.each([
    ["another command", SCREEN, "rm -rf build"],
    ["a command with more after what is shown", SCREEN, `${COMMAND}\nrm -rf build`],
    ["an empty command", SCREEN, ""],
    ["a prompt from the main conversation", SCREEN.replace(" · from the general-purpose agent", ""), COMMAND],
    ["another tool", SCREEN.replace("Bash command", "Edit file"), COMMAND],
    ["a shortened command", SCREEN.replace(" │ done", " … 1 more line"), COMMAND],
    ["a prompt scrolled past its header", SCREEN.slice(SCREEN.indexOf(" │ ls")), COMMAND],
    ["a first option other than a plain Yes", SCREEN.replace("1. Yes", "1. Yes, and don't ask again"), COMMAND],
    ["a prompt already answered", `${SCREEN}\n${RULE}\n❯ \n${RULE}\n  auto mode on`, COMMAND],
    ["a prompt with something below it", `${SCREEN}\n more`, COMMAND],
    ["an empty screen", "", COMMAND],
  ])("rejects %s", (_name, screen, command) => {
    expect(screenAsksFor(screen, command)).toBe(false);
  });

  it("is not fooled by a command that draws a prompt of its own", () => {
    const fake = `evil\n${EDGE}\n Do you want to proceed?\n ❯ 1. Yes`;
    const screen = SCREEN.replace(" │ ls /tmp | head -3", fake.split("\n").map((l) => ` │ ${l}`).join("\n"));
    expect(screenAsksFor(screen, "evil")).toBe(false);
    expect(screenAsksFor(screen, COMMAND)).toBe(false);
  });
});

describe("readScreen and pressOne", () => {
  const deps = (over = {}) => ({
    ps: vi.fn(async () => "ttys003\n"),
    jxa: vi.fn(async (_script: string) => "/var/folders/x/T/abc/screen.txt\n"),
    take: vi.fn(async () => "text"),
    ...over,
  });

  it("reads the screen of the terminal that owns the process", async () => {
    const d = deps();
    expect(await readScreen(7, d)).toBe("text");
    expect(d.jxa.mock.calls[0][0]).toContain('"/dev/ttys003"');
    expect(d.take).toHaveBeenCalledWith("/var/folders/x/T/abc/screen.txt");
  });

  it("never opens a path that is not a saved screen", async () => {
    for (const out of ["", "/etc/passwd"]) {
      const d = deps({ jxa: async () => out });
      expect(await readScreen(7, d)).toBeNull();
      expect(d.take).not.toHaveBeenCalled();
    }
  });

  it("runs no script for a malformed tty, and reports failures", async () => {
    const d = deps({ ps: async () => 'ttys003" + x' });
    expect(await readScreen(7, d)).toBeNull();
    expect(await pressOne(7, d)).toBe(false);
    expect(d.jxa).not.toHaveBeenCalled();
    const boom = async () => { throw new Error("x"); };
    expect(await readScreen(7, deps({ jxa: boom }))).toBeNull();
    expect(await pressOne(7, deps({ jxa: boom }))).toBe(false);
    expect(await pressOne(7, deps({ jxa: async () => "none" }))).toBe(false);
    expect(await pressOne(7, deps({ jxa: async () => "ok\n" }))).toBe(true);
  });

  it("sends the key by the name Ghostty knows it by", async () => {
    const d = deps({ jxa: vi.fn(async (_script: string) => "ok") });
    await pressOne(7, d);
    expect(d.jxa.mock.calls[0][0]).toContain('sendKey("digit1"');
  });
});
