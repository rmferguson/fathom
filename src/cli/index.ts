#!/usr/bin/env node
import { readFileSync } from "fs";
import * as path from "path";
import { execSync } from "child_process";
import { Command } from "commander";
import {
  readEvents,
  aggregate,
  filterByProject,
  pruneEvents,
  defaultSinkPath,
} from "../aggregator";
import { FathomEvent } from "../schema/v1";
import { runInstall, runUninstall } from "../install";

/**
 * Thrown by resolveProject() when --project is set to a value that matches no
 * recorded events. Caught at the action handler so commands can fail cleanly
 * with a non-zero exit without process.exit() inside library code (which would
 * make resolveProject untestable).
 */
export class ProjectNotFoundError extends Error {
  constructor(
    message: string,
    readonly knownDirs: string[]
  ) {
    super(message);
    this.name = "ProjectNotFoundError";
  }
}

let _cachedProjectDir: string | undefined;
function currentProjectDir(): string {
  // Memoize: shell-execing git on every CLI invocation is wasteful and the
  // cwd cannot change within a single CLI process. FATHOM_PROJECT lets users
  // override entirely, skipping the git subprocess.
  if (_cachedProjectDir !== undefined) return _cachedProjectDir;
  if (process.env.FATHOM_PROJECT) {
    _cachedProjectDir = process.env.FATHOM_PROJECT;
    return _cachedProjectDir;
  }
  try {
    _cachedProjectDir = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
  } catch {
    _cachedProjectDir = process.cwd();
  }
  return _cachedProjectDir;
}

export function resolveProject(
  allEvents: FathomEvent[],
  query: string
): { events: FathomEvent[]; label: string } {
  const normalized = query.replace(/\/$/, "");
  const knownDirs = [...new Set(allEvents.map((e) => e.project_dir).filter(Boolean))];

  // Exact path match
  if (knownDirs.includes(normalized)) {
    return { events: filterByProject(allEvents, normalized), label: normalized };
  }

  // Basename match (e.g. "fathom" → "/home/user/projects/side/fathom")
  const matches = knownDirs.filter((d) => path.basename(d) === normalized);
  if (matches.length === 1) {
    return { events: filterByProject(allEvents, matches[0]), label: matches[0] };
  }
  if (matches.length > 1) {
    const filtered = allEvents.filter((e) => matches.includes(e.project_dir));
    return { events: filtered, label: matches.join(", ") };
  }

  throw new ProjectNotFoundError(`No project matching "${query}" found.`, knownDirs);
}

// ---------------------------------------------------------------------------
// Gap 3: session detail command — resolveSession + error types
// ---------------------------------------------------------------------------

export class SessionNotFoundError extends Error {
  constructor(
    message: string,
    readonly knownPrefixes: string[]
  ) {
    super(message);
    this.name = "SessionNotFoundError";
  }
}

export class SessionNotUniqueError extends Error {
  constructor(
    message: string,
    readonly matches: string[]
  ) {
    super(message);
    this.name = "SessionNotUniqueError";
  }
}

/**
 * Resolve a session_id prefix to a unique session's events.
 *
 * Mirrors resolveProject semantics: prefix must be >= 8 chars; an exact match
 * or unique prefix match wins; ambiguous prefix throws SessionNotUniqueError;
 * no match throws SessionNotFoundError.
 */
export function resolveSession(
  allEvents: FathomEvent[],
  idPrefix: string
): { events: FathomEvent[]; sessionId: string } {
  if (idPrefix.length < 8) {
    throw new SessionNotFoundError(
      `Session ID prefix must be at least 8 characters (got ${idPrefix.length}).`,
      []
    );
  }

  const knownIds = [...new Set(allEvents.map((e) => e.session_id).filter(Boolean))];

  // Exact match first
  if (knownIds.includes(idPrefix)) {
    return {
      events: allEvents.filter((e) => e.session_id === idPrefix),
      sessionId: idPrefix,
    };
  }

  // Prefix match
  const matches = knownIds.filter((id) => id.startsWith(idPrefix));
  if (matches.length === 1) {
    return {
      events: allEvents.filter((e) => e.session_id === matches[0]),
      sessionId: matches[0],
    };
  }
  if (matches.length > 1) {
    throw new SessionNotUniqueError(
      `Ambiguous session ID prefix "${idPrefix}" matches ${matches.length} sessions. Provide more characters.`,
      matches.map((id) => id.slice(0, 8))
    );
  }

  const known8 = knownIds.map((id) => id.slice(0, 8));
  throw new SessionNotFoundError(`No session matching prefix "${idPrefix}" found.`, known8);
}

/**
 * Filter events to those whose timestamp falls inside [since, until].
 * Bounds are ISO 8601 strings; either may be undefined (open-ended).
 * Used by all CLI commands that accept --since/--until.
 */
export function filterByTimeRange(
  events: FathomEvent[],
  since?: string,
  until?: string
): FathomEvent[] {
  if (!since && !until) return events;
  const sinceMs = since ? Date.parse(since) : -Infinity;
  const untilMs = until ? Date.parse(until) : Infinity;
  if (Number.isNaN(sinceMs)) throw new Error(`Invalid --since value: ${since}`);
  if (Number.isNaN(untilMs)) throw new Error(`Invalid --until value: ${until}`);
  return events.filter((e) => {
    const ts = Date.parse(e.timestamp);
    return ts >= sinceMs && ts <= untilMs;
  });
}

interface LoadOpts {
  all?: boolean;
  project?: string;
  since?: string;
  until?: string;
}

// Cache readEvents() result for the lifetime of the CLI process so commands
// that call loadEvents() multiple times don't re-read the JSONL each time.
let _cachedEvents: FathomEvent[] | undefined;
async function loadAllEventsCached(): Promise<FathomEvent[]> {
  if (_cachedEvents !== undefined) return _cachedEvents;
  _cachedEvents = await readEvents();
  return _cachedEvents;
}

async function loadEvents({ all, project, since, until }: LoadOpts) {
  const allEvents = await loadAllEventsCached();
  let scoped: FathomEvent[];
  let projectLabel: string | null;
  if (all) {
    scoped = allEvents;
    projectLabel = null;
  } else if (project) {
    const { events, label } = resolveProject(allEvents, project);
    scoped = events;
    projectLabel = label;
  } else {
    const projectDir = currentProjectDir();
    scoped = filterByProject(allEvents, projectDir);
    projectLabel = projectDir;
  }
  scoped = filterByTimeRange(scoped, since, until);
  return { events: scoped, projectLabel };
}

/**
 * Parse the --count flag value as a positive integer. Returns the default when
 * the flag is missing or invalid (with a stderr warning). The previous
 * implementation used parseInt() unguarded, which let "abc" → NaN flow into
 * Array.prototype.slice(0, NaN) and silently return the entire list.
 */
export function parseCount(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    console.error(`Invalid --count value "${value}"; using default ${defaultValue}.`);
    return defaultValue;
  }
  return n;
}

const { version: pkgVersion } = JSON.parse(
  readFileSync(path.join(__dirname, "../../package.json"), "utf8")
) as { version: string };

const program = new Command();

program
  .name("fathom")
  .description("Hooks-based telemetry for Claude Code sessions")
  .version(pkgVersion);

/**
 * Wraps an action handler so library exceptions (ProjectNotFoundError, bad
 * --since/--until) become a clean stderr message and exit 1, never a stack
 * trace. Keeps process.exit out of library functions; only the top-level
 * action layer gets to terminate the process.
 */
function runAction(fn: (opts: Record<string, unknown>) => Promise<void> | void) {
  return async (opts: Record<string, unknown>) => {
    try {
      await fn(opts);
    } catch (e) {
      if (e instanceof ProjectNotFoundError) {
        console.error(e.message);
        console.error(
          `Known projects:\n${e.knownDirs.map((d) => `  ${d}`).join("\n") || "  (none)"}`
        );
        process.exitCode = 1;
        return;
      }
      if (e instanceof SessionNotFoundError) {
        console.error(e.message);
        if (e.knownPrefixes.length > 0) {
          console.error(
            `Known sessions (8-char prefix):\n${e.knownPrefixes.map((p) => `  ${p}`).join("\n")}`
          );
        }
        process.exitCode = 1;
        return;
      }
      if (e instanceof SessionNotUniqueError) {
        console.error(e.message);
        console.error(
          `Matching prefixes:\n${e.matches.map((m) => `  ${m}`).join("\n")}`
        );
        process.exitCode = 1;
        return;
      }
      console.error((e as Error).message ?? String(e));
      process.exitCode = 1;
    }
  };
}

program
  .command("summary")
  .description("Show stats for the most recent session")
  .option("--all", "Include all projects")
  .option("--project <name>", "Filter by project name or path")
  .option("--since <iso>", "Only include events at or after this ISO timestamp")
  .option("--until <iso>", "Only include events at or before this ISO timestamp")
  .option("--json", "Emit machine-readable JSON instead of formatted text")
  .action(
    runAction(async (opts) => {
      const { events, projectLabel } = await loadEvents(opts as LoadOpts);
      if (events.length === 0) {
        if (opts.json) console.log(JSON.stringify({ session: null, projectLabel }));
        else console.log("No events recorded yet. Run: fathom install");
        return;
      }
      const { sessions } = aggregate(events);
      const last = sessions[0];
      if (!last) {
        if (opts.json) console.log(JSON.stringify({ session: null, projectLabel }));
        else console.log("No sessions found.");
        return;
      }

      if (opts.json) {
        const topTools = Object.entries(last.tool_calls)
          .sort(([, a], [, b]) => b - a)
          .slice(0, 5)
          .map(([tool, count]) => ({ tool, count }));
        console.log(JSON.stringify({ session: last, top_tools: topTools, projectLabel }, null, 2));
        return;
      }

      const durationStr = last.wall_time_ms
        ? `${(last.wall_time_ms / 60000).toFixed(1)}m`
        : "unknown";

      const topTools = Object.entries(last.tool_calls)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5);

      if (projectLabel) console.log(`\nProject: ${projectLabel}`);
      console.log(`\nSession: ${last.session_id.slice(0, 8)}...`);
      console.log(`Started: ${last.started_at}`);
      console.log(`Duration: ${durationStr}`);
      if (last.turn_count > 0) {
        console.log(`Turns: ${last.turn_count}`);
      }
      console.log(`\nTokens`);
      console.log(`  Total:        ${last.total_tokens.toLocaleString()}`);
      console.log(`  Input:        ${last.input_tokens.toLocaleString()}`);
      console.log(`  Output:       ${last.output_tokens.toLocaleString()}`);
      console.log(`  Cache read:   ${last.cache_read_tokens.toLocaleString()}`);
      console.log(`\nTop tools`);
      for (const [tool, count] of topTools) {
        const avgMs = last.tool_avg_duration_ms?.[tool];
        const durStr = avgMs !== undefined ? `  avg ${avgMs}ms` : "";
        console.log(`  ${tool.padEnd(20)} ${count}${durStr}`);
      }
      if (last.cost_usd > 0) {
        console.log(`\nEstimated cost (Agent tool only): $${last.cost_usd.toFixed(4)}`);
      }
      const subagentEntries = Object.values(last.subagents);
      if (subagentEntries.length > 0) {
        console.log(`\nSubagents`);
        for (const sub of subagentEntries.sort((a, b) => b.dispatches - a.dispatches)) {
          const tokenStr =
            sub.total_tokens > 0
              ? `, tokens=${sub.total_tokens.toLocaleString()} cost=$${sub.cost_usd.toFixed(4)}`
              : "";
          console.log(
            `  ${sub.agent_type.padEnd(20)} ${sub.dispatches} dispatched, ${sub.completions} completed${tokenStr}`
          );
        }
      }
      if (last.errors > 0) {
        console.log(`\nErrors: ${last.errors}`);
      }
      if (last.compaction_count > 0) {
        console.log(`\nCompactions: ${last.compaction_count}`);
      }
    })
  );

program
  .command("sessions")
  .description("List recent sessions")
  .option("-n, --count <n>", "Number of sessions to show", "10")
  .option("--all", "Include all projects")
  .option("--project <name>", "Filter by project name or path")
  .option("--since <iso>", "Only include events at or after this ISO timestamp")
  .option("--until <iso>", "Only include events at or before this ISO timestamp")
  .option("--json", "Emit machine-readable JSON instead of formatted text")
  .option(
    "--group-by-project",
    "Emit one row per project with rolled-up totals instead of per-session rows"
  )
  .action(
    runAction(async (opts) => {
      const { events, projectLabel } = await loadEvents(opts as LoadOpts);

      // --group-by-project: roll up totals across all sessions per project dir.
      if (opts.groupByProject) {
        const { sessions } = aggregate(events);
        const byProject = new Map<
          string,
          { sessions: number; total_tokens: number; tool_calls_total: number; cost_usd: number }
        >();
        for (const s of sessions) {
          const dir = s.project_dir || "";
          const row = byProject.get(dir) ?? {
            sessions: 0,
            total_tokens: 0,
            tool_calls_total: 0,
            cost_usd: 0,
          };
          row.sessions++;
          row.total_tokens += s.total_tokens;
          row.tool_calls_total += Object.values(s.tool_calls).reduce((a, b) => a + b, 0);
          row.cost_usd += s.cost_usd;
          byProject.set(dir, row);
        }
        const rows = [...byProject.entries()].map(([dir, totals]) => ({
          project_dir: dir,
          project_basename: path.basename(dir),
          ...totals,
        }));
        if (opts.json) {
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        console.log(
          `\n${"PROJECT".padEnd(20)} ${"SESSIONS".padStart(8)} ${"TOKENS".padStart(12)} ${"TOOLS".padStart(8)} ${"COST".padStart(10)}`
        );
        console.log("─".repeat(62));
        for (const r of rows) {
          const costStr = r.cost_usd > 0 ? `$${r.cost_usd.toFixed(2)}` : "-";
          console.log(
            `${r.project_basename.padEnd(20)} ${String(r.sessions).padStart(8)} ${r.total_tokens.toLocaleString().padStart(12)} ${String(r.tool_calls_total).padStart(8)} ${costStr.padStart(10)}`
          );
        }
        return;
      }

      if (events.length === 0) {
        if (opts.json) console.log(JSON.stringify([]));
        else console.log("No events recorded yet. Run: fathom install");
        return;
      }
      const { sessions } = aggregate(events);
      const n = parseCount(opts.count as string | undefined, 10);

      // Determine whether to show a PROJECT column: show it when the scope spans
      // multiple projects (--all with no single project filter, or --project matching multiple).
      const multiProject = !projectLabel;

      if (opts.json) {
        const rows = sessions.slice(0, n).map((s) => ({
          session_id: s.session_id,
          project_dir: s.project_dir,
          started_at: s.started_at,
          ended_at: s.ended_at,
          wall_time_ms: s.wall_time_ms,
          total_tokens: s.total_tokens,
          tool_calls_total: Object.values(s.tool_calls).reduce((a, b) => a + b, 0),
          cost_usd: s.cost_usd,
          turn_count: s.turn_count,
        }));
        console.log(JSON.stringify(rows, null, 2));
        return;
      }

      if (projectLabel) console.log(`\nProject: ${projectLabel}`);

      if (multiProject) {
        // Wide table with PROJECT column
        console.log(
          `\n${"SESSION".padEnd(12)} ${"PROJECT".padEnd(16)} ${"STARTED".padEnd(24)} ${"TOKENS".padStart(10)} ${"TOOLS".padStart(8)} ${"TURNS".padStart(8)}`
        );
        console.log("─".repeat(83));
        const shown = sessions.slice(0, n);
        for (const s of shown) {
          const id = s.session_id.slice(0, 8) + "...";
          const proj = path.basename(s.project_dir || "").slice(0, 15).padEnd(16);
          const toolCount = Object.values(s.tool_calls).reduce((a, b) => a + b, 0);
          console.log(
            `${id.padEnd(12)} ${proj} ${s.started_at.slice(0, 23).padEnd(24)} ${s.total_tokens.toLocaleString().padStart(10)} ${String(toolCount).padStart(8)} ${String(s.turn_count).padStart(8)}`
          );
        }
        if (sessions.length > shown.length) {
          const hidden = sessions.length - shown.length;
          console.log(
            `\n... ${hidden} more session${hidden === 1 ? "" : "s"} not shown (total ${sessions.length}). Use -n ${sessions.length} or --count ${sessions.length} to see all.`
          );
        }
      } else {
        // Narrow table (single-project scope)
        console.log(
          `\n${"SESSION".padEnd(12)} ${"STARTED".padEnd(24)} ${"TOKENS".padStart(10)} ${"TOOLS".padStart(8)} ${"TURNS".padStart(8)}`
        );
        console.log("─".repeat(67));
        const shown = sessions.slice(0, n);
        for (const s of shown) {
          const id = s.session_id.slice(0, 8) + "...";
          const toolCount = Object.values(s.tool_calls).reduce((a, b) => a + b, 0);
          console.log(
            `${id.padEnd(12)} ${s.started_at.slice(0, 23).padEnd(24)} ${s.total_tokens.toLocaleString().padStart(10)} ${String(toolCount).padStart(8)} ${String(s.turn_count).padStart(8)}`
          );
        }
        if (sessions.length > shown.length) {
          const hidden = sessions.length - shown.length;
          console.log(
            `\n... ${hidden} more session${hidden === 1 ? "" : "s"} not shown (total ${sessions.length}). Use -n ${sessions.length} or --count ${sessions.length} to see all.`
          );
        }
      }
    })
  );

program
  .command("session <id>")
  .description("Show full detail for a single session (id prefix ok, min 8 chars)")
  .option("--all", "Search across all projects (default: current project only)")
  .option("--timeline", "Include chronological event timeline")
  .option("--json", "Emit machine-readable JSON")
  .action(async (idArg: string, opts: Record<string, unknown>) => {
    try {
      const idPrefix = idArg;
      // Load events — either all or current project only.
      const loadOpts: LoadOpts = opts.all ? { all: true } : {};
      const { events: scopedEvents } = await loadEvents(loadOpts);

      const { events: sessionEvents, sessionId } = resolveSession(scopedEvents, idPrefix);

      // Build session summary by aggregating only this session's events.
      const { sessions } = aggregate(sessionEvents);
      const s = sessions[0];

      // Build error list: tool_failure events + tool_use{success:false} events.
      // Import the payload types inline since they're already imported via aggregator.
      type TUP = { tool_name: string; tool_use_id?: string; success?: boolean; error?: string };
      type TFP = { tool_name: string; tool_use_id?: string; error?: string };
      const errors: Array<{ timestamp: string; tool_name: string; error: string }> = [];
      const erroredIds = new Set<string>();
      for (const ev of sessionEvents) {
        if (ev.event_type === "tool_use") {
          const p = ev.payload as TUP;
          if (!p.success) {
            const key = p.tool_use_id ?? ev.timestamp;
            if (!erroredIds.has(key)) {
              erroredIds.add(key);
              errors.push({
                timestamp: ev.timestamp,
                tool_name: p.tool_name,
                error: p.error ?? "(failed)",
              });
            }
          }
        } else if (ev.event_type === "tool_failure") {
          const p = ev.payload as TFP;
          const key = p.tool_use_id ?? ev.timestamp;
          if (!erroredIds.has(key)) {
            erroredIds.add(key);
            errors.push({
              timestamp: ev.timestamp,
              tool_name: p.tool_name,
              error: p.error ?? "(failed)",
            });
          }
        }
      }

      // Build timeline (when --timeline requested).
      const TIMELINE_TYPES = new Set([
        "tool_use",
        "tool_failure",
        "subagent_start",
        "subagent_stop",
        "notification",
      ]);
      const timeline = sessionEvents
        .filter((ev) => TIMELINE_TYPES.has(ev.event_type))
        .map((ev) => {
          type GenP = Record<string, unknown>;
          const p = ev.payload as GenP;
          return {
            timestamp: ev.timestamp,
            event_type: ev.event_type,
            tool_name: (p.tool_name as string | undefined) ?? undefined,
            agent_type: (p.agent_type as string | undefined) ?? undefined,
            duration_ms: (p.duration_ms as number | undefined) ?? undefined,
          };
        });

      if (opts.json) {
        const out = {
          session: s,
          errors,
          ...(opts.timeline ? { timeline } : {}),
        };
        console.log(JSON.stringify(out, null, 2));
        return;
      }

      // Text output
      const duration = s?.wall_time_ms
        ? `${(s.wall_time_ms / 60000).toFixed(1)}m`
        : "unknown";

      console.log(`\nSession: ${sessionId}`);
      console.log(`Project: ${s?.project_dir ?? "(unknown)"}`);
      console.log(`Started: ${s?.started_at ?? "-"}`);
      console.log(`Ended:   ${s?.ended_at ?? "-"}`);
      console.log(`Duration: ${duration}`);
      if ((s?.turn_count ?? 0) > 0) {
        console.log(`Turns: ${s!.turn_count}`);
      }

      console.log(`\nTokens`);
      console.log(`  Total:        ${(s?.total_tokens ?? 0).toLocaleString()}`);
      console.log(`  Input:        ${(s?.input_tokens ?? 0).toLocaleString()}`);
      console.log(`  Output:       ${(s?.output_tokens ?? 0).toLocaleString()}`);
      console.log(`  Cache read:   ${(s?.cache_read_tokens ?? 0).toLocaleString()}`);

      const toolEntries = Object.entries(s?.tool_calls ?? {}).sort(([, a], [, b]) => b - a);
      if (toolEntries.length > 0) {
        console.log(`\nTool calls (${toolEntries.length} distinct)`);
        for (const [tool, count] of toolEntries) {
          const avgMs = s?.tool_avg_duration_ms?.[tool];
          const durStr = avgMs !== undefined ? `  avg ${avgMs}ms` : "";
          console.log(`  ${tool.padEnd(22)} ${count}${durStr}`);
        }
      }

      const subEntries = Object.values(s?.subagents ?? {}).sort(
        (a, b) => b.dispatches - a.dispatches
      );
      if (subEntries.length > 0) {
        console.log(`\nSubagents`);
        for (const sub of subEntries) {
          const tokenStr =
            sub.total_tokens > 0
              ? `, ${sub.total_tokens.toLocaleString()} tokens, $${sub.cost_usd.toFixed(4)}`
              : "";
          console.log(
            `  ${sub.agent_type.padEnd(22)} ${sub.dispatches} dispatched, ${sub.completions} completed${tokenStr}`
          );
        }
      }

      if (errors.length > 0) {
        console.log(`\nErrors (${errors.length})`);
        for (const e of errors) {
          console.log(`  ${e.timestamp}  ${e.tool_name}  ${e.error}`);
        }
      }
      if ((s?.compaction_count ?? 0) > 0) {
        console.log(`\nCompactions: ${s!.compaction_count}`);
      }

      if (s?.cost_usd && s.cost_usd > 0) {
        console.log(`\nEstimated cost (Agent tool only): $${s.cost_usd.toFixed(4)}`);
      }

      if (opts.timeline && timeline.length > 0) {
        console.log(`\nTimeline (${timeline.length} events)`);
        for (const ev of timeline) {
          const label =
            ev.tool_name ?? ev.agent_type ?? ev.event_type;
          const dur = ev.duration_ms !== undefined ? ` (${ev.duration_ms}ms)` : "";
          console.log(`  ${ev.timestamp}  ${ev.event_type.padEnd(15)} ${label}${dur}`);
        }
      }
    } catch (e) {
      if (e instanceof SessionNotFoundError) {
        console.error(e.message);
        if (e.knownPrefixes.length > 0) {
          console.error(
            `Known sessions (8-char prefix):\n${e.knownPrefixes.map((p) => `  ${p}`).join("\n")}`
          );
        }
        process.exitCode = 1;
        return;
      }
      if (e instanceof SessionNotUniqueError) {
        console.error(e.message);
        console.error(`Matching prefixes:\n${e.matches.map((m) => `  ${m}`).join("\n")}`);
        process.exitCode = 1;
        return;
      }
      console.error((e as Error).message ?? String(e));
      process.exitCode = 1;
    }
  });

program
  .command("trend")
  .description("Show token usage trend across sessions")
  .option("--all", "Include all projects")
  .option("--project <name>", "Filter by project name or path")
  .option("--since <iso>", "Only include events at or after this ISO timestamp")
  .option("--until <iso>", "Only include events at or before this ISO timestamp")
  .option("--json", "Emit machine-readable JSON instead of formatted text")
  .action(
    runAction(async (opts) => {
      const { events, projectLabel } = await loadEvents(opts as LoadOpts);
      if (events.length === 0) {
        if (opts.json)
          console.log(
            JSON.stringify({ total_sessions: 0, total_tokens: 0, top_tools: [], projectLabel })
          );
        else console.log("No events recorded yet. Run: fathom install");
        return;
      }
      const summary = aggregate(events);
      const { total_sessions, total_tokens, total_cost_usd, top_tools, subagent_totals } = summary;

      if (opts.json) {
        const avg = total_sessions > 0 ? Math.round(total_tokens / total_sessions) : 0;
        console.log(
          JSON.stringify(
            {
              total_sessions,
              total_tokens,
              avg_tokens_per_session: avg,
              total_cost_usd,
              top_tools: top_tools.slice(0, 8),
              subagent_totals,
              total_compactions: summary.total_compactions,
              total_turns: summary.total_turns,
              avg_turns_per_session: summary.avg_turns_per_session,
              projectLabel,
            },
            null,
            2
          )
        );
        return;
      }

      if (projectLabel) console.log(`\nProject: ${projectLabel}`);
      console.log(`\nAll-time across ${total_sessions} sessions`);
      console.log(`  Total tokens:  ${total_tokens.toLocaleString()}`);
      if (total_sessions > 0) {
        console.log(
          `  Avg per session: ${Math.round(total_tokens / total_sessions).toLocaleString()}`
        );
      }
      if (summary.total_turns > 0 && total_sessions > 0) {
        console.log(`  Avg turns/session: ${summary.avg_turns_per_session.toFixed(1)}`);
      }
      if (total_cost_usd > 0) {
        console.log(`  Estimated cost (Agent tool only): $${total_cost_usd.toFixed(4)}`);
      }
      console.log(`\nTop tools (all-time)`);
      for (const { tool, count } of top_tools.slice(0, 8)) {
        console.log(`  ${tool.padEnd(20)} ${count}`);
      }
      const subEntries = Object.values(subagent_totals);
      if (subEntries.length > 0) {
        console.log(`\nSubagents (all-time)`);
        for (const sub of subEntries.sort((a, b) => b.dispatches - a.dispatches)) {
          const tokenStr =
            sub.total_tokens > 0
              ? `, tokens=${sub.total_tokens.toLocaleString()} cost=$${sub.cost_usd.toFixed(4)}`
              : "";
          console.log(
            `  ${sub.agent_type.padEnd(20)} ${sub.dispatches} dispatched, ${sub.completions} completed${tokenStr}`
          );
        }
        // Surface cross-agent subagent token cost as a fraction of total cost
        const subTotalCost = subEntries.reduce((a, s) => a + s.cost_usd, 0);
        if (subTotalCost > 0 && total_cost_usd > 0) {
          const pct = ((subTotalCost / total_cost_usd) * 100).toFixed(1);
          console.log(
            `  Subagent token cost: $${subTotalCost.toFixed(4)} (${pct}% of total estimated cost)`
          );
        }
      }
      if (summary.total_compactions > 0) {
        const avgComp = total_sessions > 0
          ? (summary.total_compactions / total_sessions).toFixed(1)
          : "0";
        console.log(`\nCompactions: ${summary.total_compactions} total (avg ${avgComp}/session)`);
      }
    })
  );

program
  .command("export")
  .description("Export raw events as JSON")
  .option("--format <fmt>", "Output format: json|jsonl", "jsonl")
  .option("--all", "Include all projects")
  .option("--project <name>", "Filter by project name or path")
  .option("--since <iso>", "Only include events at or after this ISO timestamp")
  .option("--until <iso>", "Only include events at or before this ISO timestamp")
  .action(
    runAction(async (opts) => {
      const { events } = await loadEvents(opts as LoadOpts);
      if (opts.format === "json") {
        console.log(JSON.stringify(events, null, 2));
      } else {
        for (const e of events) {
          console.log(JSON.stringify(e));
        }
      }
    })
  );

program
  .command("projects")
  .description("List all projects that have recorded events")
  .action(async () => {
    const events = await readEvents();
    const dirs = [...new Set(events.map((e) => e.project_dir).filter(Boolean))].sort();
    if (dirs.length === 0) {
      console.log("No projects recorded yet.");
      return;
    }
    for (const d of dirs) {
      console.log(d);
    }
  });

program
  .command("prune")
  .description("Remove old events from the sink file")
  .option("--before <iso>", "Drop events with a timestamp before this ISO date")
  .option("--keep-days <n>", "Drop events older than N days (shorthand for --before)")
  .option("--yes", "Skip confirmation prompt")
  .action(
    runAction(async (opts) => {
      const before = opts.before as string | undefined;
      const keepDays = opts.keepDays as string | undefined;

      if (!before && !keepDays) {
        console.error("Specify --before <iso> or --keep-days <n>.");
        process.exitCode = 1;
        return;
      }
      if (before && keepDays) {
        console.error("Use --before or --keep-days, not both.");
        process.exitCode = 1;
        return;
      }

      let cutoffMs: number;
      if (keepDays !== undefined) {
        const n = Number(keepDays);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
          console.error(`Invalid --keep-days value "${keepDays}"; must be a positive integer.`);
          process.exitCode = 1;
          return;
        }
        cutoffMs = Date.now() - n * 86_400_000;
      } else {
        cutoffMs = Date.parse(before!);
        if (Number.isNaN(cutoffMs)) {
          console.error(`Invalid --before value "${before}"; expected ISO 8601.`);
          process.exitCode = 1;
          return;
        }
      }

      const sinkPath = defaultSinkPath();
      const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10);

      if (!opts.yes) {
        process.stdout.write(`Remove events before ${cutoffDate} from ${sinkPath}? [y/N] `);
        const answer = await new Promise<string>((resolve) => {
          process.stdin.setEncoding("utf8");
          process.stdin.once("data", (chunk: string) => resolve(chunk.trim()));
        });
        if (answer.toLowerCase() !== "y") {
          console.log("Aborted.");
          return;
        }
      }

      const { removed, kept, bytesRecovered } = await pruneEvents(cutoffMs, sinkPath);

      if (removed === 0) {
        console.log(`No events before ${cutoffDate} found.`);
      } else {
        const kb = (bytesRecovered / 1024).toFixed(1);
        console.log(
          `Removed ${removed} event${removed === 1 ? "" : "s"} (${kb} KB). ${kept} event${kept === 1 ? "" : "s"} remaining.`
        );
      }
    })
  );

program
  .command("install")
  .description("Register fathom hook handlers in Claude Code settings")
  .option(
    "--local",
    "Install to .claude/settings.local.json in cwd instead of ~/.claude/settings.json"
  )
  .action((opts) => {
    runInstall(opts.local ?? false);
  });

program
  .command("uninstall")
  .description("Remove fathom hook handlers from Claude Code settings")
  .option(
    "--local",
    "Uninstall from .claude/settings.local.json in cwd instead of ~/.claude/settings.json"
  )
  .action((opts) => {
    runUninstall(opts.local ?? false);
  });

// Allow importing this module from tests without auto-parsing argv. Skip the
// CLI dispatch when loaded via `import` (require.main !== module) or when the
// FATHOM_NO_AUTORUN escape hatch is set.
if (typeof require !== "undefined" && require.main === module && !process.env.FATHOM_NO_AUTORUN) {
  program.parse();
}

// Test-only: lets vitest reset the readEvents cache between cases.
export function _resetCachesForTest() {
  _cachedEvents = undefined;
  _cachedProjectDir = undefined;
}

export { program };
