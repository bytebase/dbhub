export const Comparison = ({ start, end, dbhub, toolbox }) => {
  const date = new Date(end).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const source = `https://api.npmjs.org/downloads/point/${start}:${end}`;
  const ratio = dbhub / toolbox;
  const multiple = Number(ratio.toFixed(ratio >= 10 ? 0 : 1));

  const bars = (first, second) => {
    const max = Math.max(first, second);
    // Aim for one block for the smaller value. Keep blocks legible at extreme ratios.
    const segments = Math.min(20, Math.max(10, Math.round(max / Math.min(first, second))));
    return (
      <div className="dbhub-bars">
        {[first, second].map((value, i) => (
          <div key={i}>
            <div className="dbhub-bar-label">
              <span>{i === 0 ? "DBHub" : "MCP Toolbox"}</span>
              <strong>{value.toLocaleString("en-US")}</strong>
            </div>
            <div className="dbhub-bar-track" aria-hidden="true">
              {Array.from({ length: segments }, (_, index) => {
                const fill = Math.min(1, Math.max(0, (value / max) * segments - index));
                return <span key={index} style={{ "--fill": `${100 * fill}%` }} />;
              })}
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="dbhub-comparison-grid">
      <div>
        <h3>
          <strong>93%</strong>{" "}
          <span>
            fewer tool-definition
            <br />
            tokens
          </span>
        </h3>
        {bars(261, 3901)}
        <p className="dbhub-comparison-note">
          PostgreSQL preset · Nov 21, 2026 ·{" "}
          <a href="/blog/database-mcp-server-token-benchmark-2026">Token benchmark</a>
        </p>
      </div>
      <div>
        <h3>
          <strong>{multiple > 1 ? `${multiple}×` : "30"}</strong>{" "}
          <span>
            {multiple > 1 ? "as many" : "days of"}
            <br />
            npm downloads
          </span>
        </h3>
        {bars(dbhub, toolbox)}
        <p className="dbhub-comparison-note">
          30 days ending {date} ·{" "}
          <span>
            <a href={`${source}/@bytebase/dbhub`}>DBHub</a> /{" "}
            <a href={`${source}/@toolbox-sdk/server`}>MCP Toolbox</a>
          </span>
        </p>
      </div>
    </div>
  );
};
