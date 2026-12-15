import type { ShotQuality } from "@workspace/api-client-react";

export function ShotQualityTable({ report }: { report: ShotQuality }) {
  const rows = [
    ["scene", "Scene ref."], ["keyframe", "Start keyframe"], ["first", "Frame 0"],
    ["middle", "Middle"], ["last", "Last"], ["encoded", `Last · ${report.config.Codec ?? "encoded"}`],
  ] as const;
  return (
    <section aria-label="Shot quality" className="mt-2 min-w-0 rounded-md border border-border/60 p-2 text-[11px]">
      <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 overflow-x-auto">
          <table className="w-full whitespace-nowrap text-right tabular-nums [&_td]:px-1 [&_th]:px-1 [&_th]:font-medium">
            <caption className="pb-1 text-left text-muted-foreground">Luma 0–255 · Sharpness: center 50% Laplacian variance</caption>
            <thead className="text-muted-foreground"><tr><th className="text-left">Stage</th><th>Mean</th><th>P5</th><th>P95</th><th>Sharpness</th></tr></thead>
            <tbody>{rows.map(([stage, label]) => {
              const m = report[stage];
              return <tr key={stage} className={stage === "scene" ? "text-muted-foreground" : "border-t border-border/50"}>
                <th scope="row" className="py-0.5 text-left">{label}</th>
                <td>{m?.mean.toFixed(1) ?? "—"}</td><td>{m?.p5 ?? "—"}</td><td>{m?.p95 ?? "—"}</td><td>{m?.sharpness.toFixed(2) ?? "—"}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <dl className="grid min-w-0 grid-cols-2 content-start gap-x-3 gap-y-1">
          {Object.entries(report.config).map(([key, value]) => (
            <div key={key} className={key === "Checkpoint" || key === "Precision" ? "col-span-2" : ""}>
              <dt className="inline text-muted-foreground">{key} </dt><dd className="inline [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
      {report.notes.map(note => <p className="mt-1 text-muted-foreground" key={note}>{note}</p>)}
      {report.warnings.map(warning => <p className="mt-1 text-amber-600 dark:text-amber-300" key={warning}>{warning}</p>)}
    </section>
  );
}
