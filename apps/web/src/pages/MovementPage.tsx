import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  buildMovementSeries,
  compareAll,
  comparePeriod,
  movementPeriods,
  movementWindowRange,
  movementWindows,
  shortAppName,
  summarizeMovement,
  type AppMovement,
  type CoverageHistoryEntry,
  type CoverageMetricName,
  type CoverageNote,
  type MovementCause,
  type MovementGranularity,
  type MovementPeriod,
  type MovementSeries,
  type MovementWindow,
  type RepositoryDetail
} from "@qa-buddy/shared";
import { api } from "../api";
import { CommitBreakdown } from "../components/CommitBreakdown";
import { FileBreakdown } from "../components/FileBreakdown";
import { Icon } from "../components/Icon";
import { Loading } from "../components/Loading";

const ALL = "All apps";
const UNGROUPED = "Not in a group";

const windowLabels: Record<MovementWindow, string> = { run: "Last run", "7d": "7 days", "30d": "30 days", "90d": "90 days", all: "All history" };
const metricLabels: Record<CoverageMetricName, string> = { lines: "Lines", statements: "Statements", functions: "Functions", branches: "Branches" };
const metrics = Object.keys(metricLabels) as CoverageMetricName[];
const causeLabels: Record<MovementCause, string> = {
  "untested-growth": "Untested growth",
  "growth-and-tests-lost": "Growth and tests lost",
  "tests-lost": "Tests lost",
  "size-jump": "Size jump"
};
/** Weekly view counts downs over this many recent periods; the monthly view counts them all. */
const RECENT_WEEKS = 6;

const day = (value: string | number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(value));
const number = (value: number) => Math.abs(value).toLocaleString();
const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${number(value)}`;
const points = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}`;
const pct = (value: number) => `${value.toFixed(1)}%`;
const isWindow = (value: string | null): value is MovementWindow => movementWindows.includes(value as MovementWindow);
const isMetric = (value: string | null): value is CoverageMetricName => metrics.includes(value as CoverageMetricName);

function periodLabel(period: MovementPeriod, granularity: MovementGranularity, long = false) {
  if (granularity === "month") {
    return new Intl.DateTimeFormat(undefined, { month: long ? "long" : "short", ...(long ? { year: "numeric" } : {}), timeZone: "UTC" }).format(new Date(period.start));
  }
  return long ? `the week of ${day(period.start)}` : day(period.start);
}

function cellTone(movement: AppMovement | null): string {
  if (!movement) return "untracked";
  if (movement.kind === "new") return "new";
  if (movement.kind === "small-dip") return "dip";
  if (movement.kind === "holding" || movement.deltaPoints === null) return "flat";
  const size = Math.abs(movement.deltaPoints);
  const step = size < 0.5 ? 1 : size < 2 ? 2 : size < 5 ? 3 : 4;
  return `${movement.kind === "slipping" ? "down" : "up"}-${step}`;
}

function describe(movement: AppMovement, unit: string): string {
  if (movement.kind === "new") return `First measured in this period, at ${pct(movement.toPercent)}.`;
  const { from, to } = movement;
  const deltaTotal = movement.deltaTotal ?? 0;
  const deltaCovered = movement.deltaCovered ?? 0;
  const deltaUncovered = movement.deltaUncovered ?? 0;
  const tests = from?.tests != null && to.tests != null && to.tests < from.tests ? ` Test count fell from ${number(from.tests)} to ${number(to.tests)}.` : "";
  switch (movement.cause) {
    case "untested-growth":
      return `${signed(deltaTotal)} ${unit}, ${Math.round((deltaCovered / deltaTotal) * 100)}% of them covered.${tests}`;
    case "growth-and-tests-lost":
      return `${signed(deltaTotal)} ${unit} while covered ${unit} fell by ${number(deltaCovered)}.${tests}`;
    case "tests-lost":
      return `Covered ${unit} fell by ${number(deltaCovered)} without matching growth.${tests}`;
    case "size-jump":
      return `Measured size went from ${number(from!.total)} to ${number(to.total)} ${unit}. Check whether what is counted changed, such as coverage include or exclude settings.${tests}`;
    default:
      break;
  }
  if (movement.kind === "improving") return deltaCovered > 0 ? `${signed(deltaCovered)} covered ${unit}.` : `${number(deltaTotal)} uncovered ${unit} removed.`;
  if (movement.kind === "small-dip") return `Down ${Math.abs(movement.deltaPoints ?? 0).toFixed(1)} points, with ${deltaUncovered > 0 ? `only ${signed(deltaUncovered)}` : "no new"} uncovered ${unit}.`;
  return deltaTotal ? `${signed(deltaTotal)} ${unit}, coverage steady.` : "No change.";
}

function chip(movement: AppMovement): { tone: string; label: string } {
  if (movement.kind === "slipping") {
    if (movement.explained) return { tone: "explained", label: "Explained" };
    return { tone: movement.cause === "size-jump" ? "jump" : "down", label: causeLabels[movement.cause!] };
  }
  const labels = { improving: "Improving", "small-dip": "Small dip", holding: "Holding", new: "New to tracking" } as const;
  return { tone: movement.kind === "improving" ? "up" : "neutral", label: labels[movement.kind] };
}

function Sparkline({ series, from, to }: { series: MovementSeries | undefined; from: number; to: number }) {
  if (!series || series.points.length < 2) return null;
  const first = Date.parse(series.points[0]!.recordedAt);
  const last = Date.parse(series.points[series.points.length - 1]!.recordedAt);
  const values = series.points.map((point) => (point.covered / point.total) * 100);
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (high - low < 2) [low, high] = [(low + high) / 2 - 1, (low + high) / 2 + 1];
  const span = Math.max(1, last - first);
  const x = (at: number) => Math.min(100, Math.max(0, ((at - first) / span) * 100));
  const y = (value: number) => 28 - ((value - low) / (high - low)) * 24;
  const line = series.points.map((point, index) => `${x(Date.parse(point.recordedAt)).toFixed(2)},${y(values[index]!).toFixed(2)}`).join(" ");
  return (
    <svg className="movement-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <rect x={x(from)} y={0} width={Math.max(1, x(to) - x(from))} height={30} />
      <polyline points={line} />
    </svg>
  );
}

function NoteText({ text, template }: { text: string; template: string | null }) {
  if (!template) return <>{text}</>;
  const parts = text.split(/\b([A-Z][A-Z0-9]+-\d+)\b/);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <a key={index} href={template.replaceAll("{key}", encodeURIComponent(part))} target="_blank" rel="noreferrer">{part}</a>
        ) : (
          part
        )
      )}
    </>
  );
}

function MovementRow({
  movement,
  series,
  range,
  maxUncovered,
  unit,
  groups,
  notes,
  focused,
  ticketUrlTemplate,
  repositoryId,
  githubUrl,
  metric,
  onSave,
  onDelete
}: {
  movement: AppMovement;
  series: MovementSeries | undefined;
  range: { from: number; to: number };
  maxUncovered: number;
  unit: string;
  groups: string[];
  notes: CoverageNote[];
  focused: boolean;
  ticketUrlTemplate: string | null;
  repositoryId: string;
  githubUrl: string;
  metric: CoverageMetricName;
  onSave: (movement: AppMovement, note: string) => Promise<void>;
  onDelete: (note: CoverageNote) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tag = chip(movement);
  const fromPercent = movement.fromPercent;
  const delta = movement.deltaPoints;
  const uncovered = movement.deltaUncovered;
  const barWidth = uncovered ? Math.min(50, (Math.abs(uncovered) / maxUncovered) * 50) : 0;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError("");
    try {
      await onSave(movement, text.trim());
      setEditing(false);
      setText("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save the note");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className={`movement-row${movement.explained ? " is-explained" : ""}${focused ? " is-focused" : ""}`} id={`movement-${shortAppName(movement.appName)}`}>
      <div className="movement-name">
        <strong title={movement.appName}>{shortAppName(movement.appName)}</strong>
        {groups.map((group) => <span key={group} className="count-badge movement-group">{group}</span>)}
        <p><span className={`movement-chip ${tag.tone}`}>{tag.label}</span>{describe(movement, unit)}</p>
      </div>
      <div className="movement-level" aria-label={fromPercent === null ? pct(movement.toPercent) : `${pct(fromPercent)} to ${pct(movement.toPercent)}`}>
        <div className="movement-track">
          {fromPercent !== null && (
            <>
              <span
                className={`movement-shift ${delta !== null && delta < 0 ? "down" : "up"}`}
                style={{ left: `${Math.min(fromPercent, movement.toPercent)}%`, width: `${Math.abs(movement.toPercent - fromPercent)}%` }}
              />
              <span className="movement-from" style={{ left: `${fromPercent}%` }} />
            </>
          )}
          <span className="movement-to" style={{ left: `${movement.toPercent}%` }} />
        </div>
        <span>{fromPercent === null ? pct(movement.toPercent) : `${pct(fromPercent)} → ${pct(movement.toPercent)}`}</span>
      </div>
      <div className={`movement-delta ${delta === null ? "" : delta <= -0.1 ? "down" : delta >= 0.1 ? "up" : ""}`}>
        {delta === null ? "New" : `${delta <= -0.1 ? "▼ " : delta >= 0.1 ? "▲ " : ""}${points(delta)}`}
      </div>
      <div className="movement-uncovered">
        <div className="movement-bar">
          {uncovered ? <span className={uncovered > 0 ? "added" : "removed"} style={uncovered > 0 ? { left: "50%", width: `${barWidth}%` } : { right: "50%", width: `${barWidth}%` }} /> : null}
        </div>
        <span>{uncovered === null ? "—" : signed(uncovered)}</span>
      </div>
      <Sparkline series={series} from={range.from} to={range.to} />
      {movement.kind === "slipping" && (
        <div className="movement-notes">
          {notes.map((note) => (
            <div key={note.id} className="movement-note">
              <span><strong>Why:</strong> <NoteText text={note.note} template={ticketUrlTemplate} /></span>
              <span className="muted">{day(note.fromRecordedAt)} – {day(note.toRecordedAt)}</span>
              <button type="button" className="text-button" onClick={() => void onDelete(note)}>Remove</button>
            </div>
          ))}
          {editing ? (
            <form className="movement-note-form" onSubmit={(event) => void save(event)}>
              <input
                autoFocus
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder="Why it dropped, with a ticket key if there is one"
                aria-label={`Why ${shortAppName(movement.appName)} dropped`}
                maxLength={2000}
              />
              <button type="submit" className="button button-primary button-small" disabled={busy || !text.trim()}>Save</button>
              <button type="button" className="button button-ghost button-small" onClick={() => setEditing(false)}>Cancel</button>
            </form>
          ) : (
            !movement.explained && movement.slipFrom && (
              <button type="button" className="button button-secondary button-small" onClick={() => setEditing(true)}>
                {notes.length ? "Explain the rest" : "Explain this drop"}
              </button>
            )
          )}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      )}
      {movement.from && movement.from.runId !== movement.to.runId && (
        <div className="movement-details">
          <FileBreakdown repositoryId={repositoryId} appName={movement.appName} fromRunId={movement.from.runId} toRunId={movement.to.runId} metric={metric} />
          <CommitBreakdown
            repositoryId={repositoryId}
            githubUrl={githubUrl}
            ticketUrlTemplate={ticketUrlTemplate}
            appName={movement.appName}
            fromRunId={movement.from.runId}
            toRunId={movement.to.runId}
            metric={metric}
          />
        </div>
      )}
    </li>
  );
}

export function MovementPage() {
  const { repositoryId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const [repository, setRepository] = useState<RepositoryDetail | null>(null);
  const [entries, setEntries] = useState<CoverageHistoryEntry[] | null>(null);
  const [notes, setNotes] = useState<CoverageNote[]>([]);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);

  const span = isWindow(params.get("window")) ? (params.get("window") as MovementWindow) : "7d";
  const metric = isMetric(params.get("metric")) ? (params.get("metric") as CoverageMetricName) : "lines";
  const granularity: MovementGranularity = params.get("view") === "month" ? "month" : "week";
  const periodStart = params.get("period");
  const focus = params.get("app");
  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setParams(next, { replace: true });
  };

  const loadNotes = useCallback(
    () => api<{ notes: CoverageNote[] }>(`/api/repositories/${repositoryId}/coverage/notes`).then(({ notes: result }) => setNotes(result)),
    [repositoryId]
  );

  useEffect(() => {
    Promise.all([
      api<{ repository: RepositoryDetail }>(`/api/repositories/${repositoryId}`),
      api<{ entries: CoverageHistoryEntry[] }>(`/api/repositories/${repositoryId}/coverage/history`),
      loadNotes()
    ])
      .then(([repositoryResponse, historyResponse]) => {
        setRepository(repositoryResponse.repository);
        setEntries(historyResponse.entries);
      })
      .catch((caught: Error) => setError(caught.message));
  }, [repositoryId, loadNotes]);

  const series = useMemo(
    () => (repository && entries ? buildMovementSeries(entries, metric, repository.defaultRef) : []),
    [repository, entries, metric]
  );
  const seriesByApp = useMemo(() => new Map(series.map((one) => [one.appName.toLowerCase(), one])), [series]);
  const scopes = useMemo(() => {
    const groups = repository?.appGroups ?? [];
    const grouped = new Set(groups.flatMap((group) => group.appNames.map((name) => name.toLowerCase())));
    return [
      { name: ALL, apps: null as Set<string> | null },
      ...groups.map((group) => ({ name: group.name, apps: new Set(group.appNames.map((name) => name.toLowerCase())) })),
      { name: UNGROUPED, apps: new Set(series.map((one) => one.appName.toLowerCase()).filter((name) => !grouped.has(name))) }
    ];
  }, [repository, series]);
  const scopeName = scopes.some((scope) => scope.name === params.get("scope")) ? params.get("scope")! : ALL;
  const scope = scopes.find((candidate) => candidate.name === scopeName)!;
  const inScope = (appName: string, within = scope) => !within.apps || within.apps.has(appName.toLowerCase());

  const periods = useMemo(() => movementPeriods(series, granularity), [series, granularity]);
  const selectedPeriod = periodStart ? periods.find((period) => period.start.slice(0, 10) === periodStart) ?? null : null;
  const range = selectedPeriod
    ? { from: Date.parse(selectedPeriod.start) - 1, to: Date.parse(selectedPeriod.end) - 1 }
    : movementWindowRange(series, span);
  const all = useMemo(() => (range ? compareAll(series, range.from, range.to, notes) : []), [series, range?.from, range?.to, notes]);
  const movements = all.filter((movement) => inScope(movement.appName));
  const summary = summarizeMovement(movements);
  const unit = metric;

  if (error && !repository) return <div className="page"><div className="alert alert-error" role="alert">{error}</div></div>;
  if (!repository || !entries) return <Loading label="Loading coverage movement…" />;

  const groupsOf = (appName: string) =>
    repository.appGroups.filter((group) => group.appNames.some((name) => name.toLowerCase() === appName.toLowerCase())).map((group) => group.name);
  const notesFor = (movement: AppMovement) =>
    notes.filter(
      (note) =>
        note.appName.toLowerCase() === movement.appName.toLowerCase() &&
        movement.from !== null &&
        note.toRecordedAt > movement.from.recordedAt &&
        note.fromRecordedAt < movement.to.recordedAt
    );
  const slipping = movements.filter((movement) => movement.kind === "slipping");
  const rest = movements.filter((movement) => movement.kind !== "slipping");
  const shown = showAll ? movements : slipping;
  const maxUncovered = Math.max(1, ...shown.filter((movement) => movement.cause !== "size-jump").map((movement) => Math.abs(movement.deltaUncovered ?? 0)));
  const where = scopeName === ALL ? "" : ` in ${scopeName}`;
  const when = selectedPeriod
    ? `in ${periodLabel(selectedPeriod, granularity, true)}`
    : span === "run"
      ? "since the previous run"
      : span === "all"
        ? "since tracking began"
        : `in the last ${windowLabels[span]}`;
  const jumps = summary.sizeJumps ? `${summary.sizeJumps} size ${summary.sizeJumps === 1 ? "jump" : "jumps"} to check` : "";
  const headline = summary.slipping
    ? `${summary.slipping} ${summary.slipping === 1 ? "app" : "apps"}${where} slipped ${when}, adding ${number(summary.addedUncovered)} uncovered ${unit}${jumps ? `, plus ${jumps}` : ""}`
    : `Nothing${where} slipped ${when}${jumps ? `, but there ${summary.sizeJumps === 1 ? "is" : "are"} ${jumps}` : ""}`;

  const saveNote = async (movement: AppMovement, note: string) => {
    await api(`/api/repositories/${repository.id}/coverage/notes`, {
      method: "POST",
      body: JSON.stringify({ appName: movement.appName, fromRunId: movement.slipFrom!.runId, toRunId: movement.slipTo!.runId, note })
    });
    await loadNotes();
  };
  const deleteNote = async (note: CoverageNote) => {
    try {
      await api(`/api/coverage-notes/${note.id}`, { method: "DELETE" });
      await loadNotes();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to remove the note");
    }
  };

  // Heatmap rows: every app in scope, those that went down most often first.
  const recent = granularity === "week" ? RECENT_WEEKS : periods.length;
  const heatRows = series
    .filter((one) => inScope(one.appName))
    .map((one) => {
      const cells = periods.map((period) => comparePeriod(one, period, notes));
      const latest = cells.slice(-recent);
      return {
        appName: one.appName,
        cells,
        downs: latest.filter((cell) => cell?.kind === "slipping" && !cell.explained).length,
        tracked: latest.filter(Boolean).length,
        drift: cells.reduce((sum, cell) => sum + (cell?.deltaPoints ?? 0), 0)
      };
    })
    .sort((a, b) => b.downs - a.downs || a.drift - b.drift || a.appName.localeCompare(b.appName));

  const selectCell = (period: MovementPeriod, appName: string) => {
    update({ period: period.start.slice(0, 10), app: appName });
    const movement = all.find((candidate) => candidate.appName === appName);
    if (movement?.kind !== "slipping") setShowAll(true);
    requestAnimationFrame(() => document.getElementById(`movement-${shortAppName(appName)}`)?.scrollIntoView?.({ block: "center" }));
  };

  return (
    <div className="page page-wide movement-page">
      <div className="breadcrumbs">
        <Link to="/repositories">Repositories</Link><span>/</span>
        <Link to={`/repositories/${repository.id}`}>{repository.name}</Link><span>/</span><span>Movement</span>
      </div>
      <section className="page-heading">
        <div>
          <span className="eyebrow">Coverage movement · <code>{repository.defaultRef}</code></span>
          <h1>{headline}</h1>
          {range && summary.fromPercent !== null && summary.toPercent !== null && (
            <p>
              <strong>{scopeName}</strong>: {unit} coverage {pct(summary.fromPercent)} → <strong>{pct(summary.toPercent)}</strong> across {summary.apps} apps,{" "}
              {day(range.from)} to {day(range.to)}{summary.explained ? ` · ${summary.explained} explained` : ""}
            </p>
          )}
        </div>
        <div className="heading-actions">
          <Link to={`/repositories/${repository.id}`} className="button button-secondary"><Icon name="settings" size={16} />Back to repository</Link>
        </div>
      </section>
      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {series.length === 0 ? (
        <div className="empty-state panel">
          <h2>No coverage history on {repository.defaultRef} yet</h2>
          <p>Movement compares runs of the default ref. Runs against a local working tree, with uncommitted changes or on other refs are left out.</p>
        </div>
      ) : (
        <>
          <div className="movement-controls">
            <div className="filter-tabs" role="group" aria-label="Compare period">
              {movementWindows.map((option) => (
                <button type="button" key={option} className={!selectedPeriod && span === option ? "selected" : ""} aria-pressed={!selectedPeriod && span === option} onClick={() => update({ window: option, period: null, app: null })}>
                  {windowLabels[option]}
                </button>
              ))}
              {selectedPeriod && (
                <button type="button" className="selected" aria-pressed="true" onClick={() => update({ period: null, app: null })} aria-label={`Clear ${periodLabel(selectedPeriod, granularity, true)}`}>
                  {periodLabel(selectedPeriod, granularity, true).replace(/^the /, "")} <Icon name="close" size={12} />
                </button>
              )}
            </div>
            <div className="filter-tabs" role="group" aria-label="Coverage metric">
              {metrics.map((name) => (
                <button type="button" key={name} className={metric === name ? "selected" : ""} aria-pressed={metric === name} onClick={() => update({ metric: name })}>
                  {metricLabels[name]}
                </button>
              ))}
            </div>
          </div>

          <section className="movement-scopes" aria-label="Scope">
            {scopes.map((candidate) => {
              const scoped = summarizeMovement(all.filter((movement) => inScope(movement.appName, candidate)));
              const change = scoped.fromPercent !== null && scoped.toPercent !== null ? scoped.toPercent - scoped.fromPercent : null;
              return (
                <button type="button" key={candidate.name} className="movement-scope" aria-pressed={candidate.name === scopeName} onClick={() => update({ scope: candidate.name === ALL ? null : candidate.name })}>
                  <span>{candidate.name}</span>
                  <strong>{scoped.toPercent === null ? "—" : pct(scoped.toPercent)}</strong>
                  {change !== null && <span className={`movement-delta ${change <= -0.1 ? "down" : change >= 0.1 ? "up" : ""}`}>{change <= -0.1 ? "▼ " : change >= 0.1 ? "▲ " : ""}{points(change)} pts</span>}
                  <span className={scoped.slipping || scoped.sizeJumps ? "movement-scope-alert" : "muted"}>
                    {scoped.slipping ? `${scoped.slipping} slipping` : "None slipping"}
                    {scoped.sizeJumps ? `, ${scoped.sizeJumps} size ${scoped.sizeJumps === 1 ? "jump" : "jumps"}` : ""}
                    {scoped.explained ? `, ${scoped.explained} explained` : ""} · {scoped.apps} apps
                  </span>
                </button>
              );
            })}
          </section>

          <section className="panel detail-section">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Ranked by net new uncovered {unit}</span>
                <h2>What moved</h2>
              </div>
              <p className="muted movement-help">
                Slipping means down at least 0.1 points with at least 5 more uncovered {unit}, so a big app losing a little outranks a tiny app losing a lot. Size jumps come last: they usually mean what is counted changed.
              </p>
            </div>
            {shown.length === 0 ? (
              <p className="empty-copy">Nothing{where} slipped {when}.</p>
            ) : (
              <>
                <div className="movement-columns" aria-hidden="true">
                  <span>App and likely cause</span><span>Coverage, 0 to 100%</span><span>Change, pts</span><span>Net uncovered {unit}</span><span>All history</span>
                </div>
                <ol className="movement-list">
                  {shown.map((movement) => (
                    <MovementRow
                      key={movement.appName}
                      movement={movement}
                      series={seriesByApp.get(movement.appName.toLowerCase())}
                      range={range!}
                      maxUncovered={maxUncovered}
                      unit={unit}
                      groups={groupsOf(movement.appName)}
                      notes={notesFor(movement)}
                      focused={focus === movement.appName}
                      ticketUrlTemplate={repository.ticketUrlTemplate}
                      repositoryId={repository.id}
                      githubUrl={repository.githubUrl}
                      metric={metric}
                      onSave={saveNote}
                      onDelete={deleteNote}
                    />
                  ))}
                </ol>
              </>
            )}
            {rest.length > 0 && (
              <div className="movement-more">
                <span className="muted">
                  {[
                    [rest.filter((movement) => movement.kind === "improving").length, "improving"],
                    [rest.filter((movement) => movement.kind === "holding" || movement.kind === "small-dip").length, "holding"],
                    [rest.filter((movement) => movement.kind === "new").length, "new to tracking"]
                  ]
                    .filter(([count]) => count)
                    .map(([count, label]) => `${count} ${label}`)
                    .join(" · ")}
                </span>
                <button type="button" className="button button-secondary button-small" onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Show only slipping" : `Show all ${movements.length}`}
                </button>
              </div>
            )}
          </section>

          <section className="panel detail-section">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Each cell is one app's change in that {granularity}</span>
                <h2>Period by period</h2>
              </div>
              <div className="filter-tabs" role="group" aria-label="Period size">
                {(["week", "month"] as const).map((option) => (
                  <button type="button" key={option} className={granularity === option ? "selected" : ""} aria-pressed={granularity === option} onClick={() => update({ view: option === "week" ? null : option, period: null, app: null })}>
                    {option === "week" ? "Weeks" : "Months"}
                  </button>
                ))}
              </div>
            </div>
            <p className="muted movement-help">Repeated red in a row is a habit, not a blip. Select a cell to load that {granularity} above.</p>
            <div className="table-scroll">
              <div className="movement-heat" style={{ gridTemplateColumns: `minmax(120px, 200px) repeat(${periods.length}, minmax(40px, 1fr)) 96px` }}>
                <span />
                {periods.map((period) => <span key={period.start} className="movement-heat-label">{periodLabel(period, granularity)}</span>)}
                <span className="movement-heat-label end">Down in last {Math.min(recent, periods.length)}</span>
                {heatRows.map((row) => (
                  <div key={row.appName} className="movement-heat-row" role="group" aria-label={shortAppName(row.appName)}>
                    <span className="movement-heat-app" title={row.appName}>{shortAppName(row.appName)}</span>
                    {row.cells.map((cell, index) => {
                      const period = periods[index]!;
                      const label = !cell
                        ? `${shortAppName(row.appName)}, ${periodLabel(period, granularity, true)}: not tracked yet`
                        : cell.kind === "new"
                          ? `${shortAppName(row.appName)}, ${periodLabel(period, granularity, true)}: first measured at ${pct(cell.toPercent)}`
                          : `${shortAppName(row.appName)}, ${periodLabel(period, granularity, true)}: ${pct(cell.fromPercent!)} → ${pct(cell.toPercent)} (${points(cell.deltaPoints!)} pts), ${signed(cell.deltaUncovered!)} uncovered ${unit}${cell.explained ? ", explained" : ""}`;
                      const selected = selectedPeriod?.start === period.start && focus === row.appName;
                      return (
                        <button
                          type="button"
                          key={period.start}
                          className={`movement-cell ${cellTone(cell)}${cell?.explained ? " explained" : ""}${selected ? " selected" : ""}`}
                          title={label}
                          aria-label={label}
                          disabled={!cell}
                          onClick={() => selectCell(period, row.appName)}
                        />
                      );
                    })}
                    <span className={`movement-heat-count${row.downs >= 2 ? " alert" : ""}`}>
                      {row.tracked ? `${row.downs >= 2 ? "▼ " : ""}${row.downs} of ${row.tracked}` : "—"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div className="movement-legend">
              <span className="movement-legend-ramp">
                Down
                {["down-4", "down-3", "down-2", "down-1", "flat", "up-1", "up-2", "up-3", "up-4"].map((tone) => <i key={tone} className={`movement-cell ${tone}`} />)}
                Up
              </span>
              <span>Steps at 0.1, 0.5, 2 and 5 points</span>
              <span><i className="movement-cell dip" /> Small dip</span>
              <span><i className="movement-cell down-2 explained" /> Explained</span>
              <span><i className="movement-cell new" /> First measured</span>
              <span><i className="movement-cell untracked" /> Not tracked yet</span>
            </div>
          </section>
          <p className="muted movement-footnote">
            Uses runs of <code>{repository.defaultRef}</code> only; runs against a local working tree, with uncommitted changes or on other refs are left out. Weeks start on Monday and, like months, follow UTC.
          </p>
        </>
      )}
    </div>
  );
}
