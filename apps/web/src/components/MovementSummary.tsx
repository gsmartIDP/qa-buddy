import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { shortAppName, type AppMovement, type MovementSummary as Summary } from "@qa-buddy/shared";
import { api } from "../api";

interface MovementResponse {
  summary: Summary;
  apps: AppMovement[];
}

/** One line on the repository page: what slipped in the last 7 days, linking to the movement page. */
export function MovementSummary({ repositoryId, refreshKey }: { repositoryId: string; refreshKey: string | null }) {
  const [movement, setMovement] = useState<MovementResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<MovementResponse>(`/api/repositories/${repositoryId}/coverage/movement?window=7d`)
      .then((result) => !cancelled && setMovement(result))
      .catch(() => !cancelled && setMovement(null));
    return () => { cancelled = true; };
  }, [repositoryId, refreshKey]);

  if (!movement || movement.apps.length === 0) return null;
  const { slipping, explained, sizeJumps, addedUncovered } = movement.summary;
  const names = movement.apps.filter((app) => app.kind === "slipping" && !app.explained && app.cause !== "size-jump").slice(0, 3).map((app) => shortAppName(app.appName));

  return (
    <section className={`panel movement-summary${slipping ? " has-slips" : ""}`} aria-label="Coverage movement in the last 7 days">
      <span className="eyebrow">Last 7 days</span>
      <p>
        {slipping ? (
          <>
            <strong>{slipping} {slipping === 1 ? "app" : "apps"} slipped</strong>, adding {addedUncovered.toLocaleString()} uncovered lines
            {names.length > 0 && <>: {names.join(", ")}{slipping > names.length ? " and more" : ""}</>}
          </>
        ) : (
          <strong>No app slipped</strong>
        )}
        {sizeJumps > 0 && <span className="muted"> · {sizeJumps} size {sizeJumps === 1 ? "jump" : "jumps"} to check</span>}
        {explained > 0 && <span className="muted"> · {explained} explained</span>}
      </p>
      <Link to={`/repositories/${repositoryId}/movement?window=7d`} className="button button-secondary button-small">View movement</Link>
    </section>
  );
}
