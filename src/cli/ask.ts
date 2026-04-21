/**
 * `fec-analyst ask` \u2014 natural-language dispatch to the skill toolkit.
 *
 * Usage:
 *   fec-analyst ask "who raised more in the 2024 MT Senate race?"
 *   fec-analyst ask "what changed for Tester between 2018 and 2024?" --verbose
 *   fec-analyst ask "trace WINSENATE's 2024 IE spending" --max-iterations=8
 */

import { resolveConfig } from "../core/config.ts";
import { runAsk } from "../agents/ask.ts";
import { writeFile } from "node:fs/promises";

interface Flags {
  question: string | null;
  maxIterations: number | null;
  verbose: boolean;
  write: string | null;
  showUsage: boolean;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const positional = args.filter((a) => !a.startsWith("--"));
  const maxRaw = getVal("max-iterations");
  return {
    question: positional.join(" ") || null,
    maxIterations: maxRaw ? Number.parseInt(maxRaw, 10) : null,
    verbose: args.includes("--verbose") || args.includes("-v"),
    write: getVal("write") ?? null,
    showUsage: args.includes("--stats"),
  };
}

export async function runAskCli(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  if (!flags.question) {
    console.error(
      `usage: fec-analyst ask "<question>" [--verbose] [--max-iterations=N]\n` +
        `                        [--write=path] [--stats]\n` +
        `\n` +
        `examples:\n` +
        `  fec-analyst ask "who raised more in the 2024 MT Senate race?"\n` +
        `  fec-analyst ask "what changed for Tester between 2018 and 2024?"\n` +
        `  fec-analyst ask "is anything unusual about Tim Sheehy's 2024 fundraising?"`,
    );
    return 2;
  }

  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  let result;
  try {
    result = await runAsk({
      question: flags.question,
      cfg,
      maxIterations: flags.maxIterations ?? undefined,
      verbose: flags.verbose,
    });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (flags.write) {
    await writeFile(flags.write, result.answer + "\n");
    console.error(`wrote ${flags.write}`);
  } else {
    process.stdout.write(result.answer + "\n");
  }

  if (flags.showUsage) {
    console.error(
      `\n[ask] ${result.tool_calls.length} tool call(s); ` +
        `${result.input_tokens} input / ${result.output_tokens} output tokens; ` +
        `${result.cache_read_tokens} cache read / ${result.cache_creation_tokens} cache create.`,
    );
  }

  return 0;
}
