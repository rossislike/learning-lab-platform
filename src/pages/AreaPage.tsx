import { Link, useParams } from "react-router";
import { api, useControlPlaneQuery, useControlPlaneQueryState } from "../lib/controlPlaneApi";
import { difficultyLabel, formatElapsed } from "../lib/format";

export function AreaPage() {
  const { area: areaSlug = "" } = useParams();
  const area = useControlPlaneQuery(api.areas.getBySlug, { slug: areaSlug });
  const labs = useControlPlaneQuery(api.labs.listByArea, { area: areaSlug });
  const completedLabs = useControlPlaneQuery(api.progress.completedLabs, {});
  // Its error is ignored: the catalog works without past times.
  const { value: exerciseTimes } = useControlPlaneQueryState(api.progress.exerciseTimes, {});

  if (area === undefined || labs === undefined) return <p className="muted">Loading…</p>;
  if (area === null) {
    return (
      <section className="notice">
        <h1>Unknown area</h1>
        <p><Link to="/">Back to areas</Link></p>
      </section>
    );
  }

  const completed = new Set<string>(completedLabs ?? []);
  const timesByLab = new Map((exerciseTimes ?? []).map((times) => [times.labId, times]));
  const playgrounds = labs.filter((lab) => (lab.steps?.length ?? 0) === 0);
  const scenarios = labs.filter((lab) => (lab.steps?.length ?? 0) > 0);

  return (
    <section className="catalog">
      <header className="area-header">
        <h1 className="area-title">{area.title}</h1>
        <p className="area-summary">{area.summary}</p>
      </header>
      <div className="tile-grid">
        {[...playgrounds, ...scenarios].map((lab) => {
          const times = timesByLab.get(lab._id);
          return (
          <Link key={lab.slug} to={`/${area.slug}/${lab.slug}`} className="tile tile-dark">
            <h2>{lab.title}</h2>
            <p>{lab.summary}</p>
            <span className="tile-foot">
              <span className="tile-meta">
                {lab.kind === "react" ? "React" : "Terminal"} · {difficultyLabel(lab.difficultyLabel ?? lab.difficulty)}
                {lab.steps?.length ? ` · ${lab.steps.length} steps` : " · playground"}
                {times ? (
                  <>
                    {" "}
                    <span className="tile-times">
                      Fastest {formatElapsed(times.fastestMs)} · Average {formatElapsed(times.averageMs)}
                    </span>
                  </>
                ) : null}
              </span>
              {completed.has(String(lab._id)) ? <span className="check" title="Completed">✓</span> : null}
            </span>
          </Link>
          );
        })}
      </div>
    </section>
  );
}
