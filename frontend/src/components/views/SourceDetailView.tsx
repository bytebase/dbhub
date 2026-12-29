import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useParams, Navigate } from 'react-router-dom';
import { Lock } from 'lucide-react';
import { fetchSource } from '../../api/sources';
import { ApiError } from '../../api/errors';
import type { DataSource } from '../../types/datasource';
import { PageLoading, PageLoadError } from '../WorkbenchState';
import { DB_LOGOS } from '../../lib/db-logos';
import { a11y, card, layout, text } from '../../styles';
import { colors, media, size } from '../../tokens.stylex';

const styles = stylex.create({
  sections: { gap: '1.5rem' },
  title: { display: 'flex', alignItems: 'flex-start', gap: '0.75rem', color: colors.foreground },
  logo: { flexShrink: 0, width: '2rem', height: '2rem' },
  titleText: { minWidth: 0 },
  sectionTitle: { marginBottom: '1rem', color: colors.foreground },
  fields: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(1, minmax(0, 1fr))',
      [media.sm]: 'repeat(2, minmax(0, 1fr))',
    },
    gap: '1rem',
  },
  value: { marginTop: '0.25rem', color: colors.foreground },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingInline: '0.625rem',
    paddingBlock: '0.125rem',
    borderRadius: '9999px',
    backgroundColor: `color-mix(in oklab, ${colors.success} 10%, transparent)`,
    color: colors.successForeground,
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },

  tool: {
    paddingTop: { default: '1.5rem', ':first-child': 0 },
    paddingBottom: { default: '1.5rem', ':last-child': 0 },
    borderBottomWidth: { default: size.hairline, ':last-child': 0 },
    borderColor: colors.border,
  },
  toolBody: { gap: '1rem' },
  toolHeading: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0.5rem' },
  toolName: { display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 },
  toolNameText: { color: colors.foreground },
  lock: { flexShrink: 0, width: '0.875rem', height: '0.875rem', color: colors.mutedForeground },
  description: { marginTop: '0.5rem', color: colors.foreground },

  // Below `md` each parameter is a small grid: name, type and requirement on
  // one line, the description under them. From `md` up it is a real table.
  parameters: {
    display: { default: 'block', [media.md]: 'table' },
    width: '100%',
    tableLayout: { default: null, [media.md]: 'fixed' },
    textAlign: 'start',
  },
  columns: { display: { default: 'none', [media.md]: 'table-column-group' } },
  nameColumn: { width: '23%' },
  typeColumn: { width: '15%' },
  requirementColumn: { width: '17%' },
  descriptionColumn: { width: '45%' },
  parametersHead: { display: { default: 'none', [media.md]: 'table-header-group' } },
  parametersHeadRow: { borderBottomWidth: size.hairline, borderColor: colors.border },
  columnHeader: {
    paddingBottom: '0.5rem',
    paddingInlineEnd: { default: '1rem', ':last-child': 0 },
    fontWeight: 500,
    textAlign: 'start',
  },
  parametersBody: { display: { default: 'block', [media.md]: 'table-row-group' } },
  parameter: {
    display: { default: 'grid', [media.md]: 'table-row' },
    gridTemplateColumns: 'minmax(0, 1fr) auto auto',
    alignItems: 'baseline',
    columnGap: '0.75rem',
    rowGap: '0.375rem',
    paddingBlock: { default: '0.75rem', [media.md]: 0 },
  },
  cell: {
    paddingBlock: { default: null, [media.md]: '0.625rem' },
    verticalAlign: 'top',
  },
  cellGap: { paddingInlineEnd: { default: null, [media.md]: '1rem' } },
  parameterName: { minWidth: 0, fontWeight: 500, textAlign: 'start' },
  parameterDescription: { gridColumn: 'span 3 / span 3', color: colors.foreground },
});

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt {...stylex.props(text.label, text.muted)}>{label}</dt>
      <dd {...stylex.props(text.code, text.mono, text.anywhere, styles.value)}>{children}</dd>
    </div>
  );
}

export default function SourceDetailView() {
  const { sourceId } = useParams<{ sourceId: string }>();
  const [source, setSource] = useState<DataSource | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (!sourceId) return;

    let active = true;
    setIsLoading(true);
    setError(null);

    fetchSource(sourceId)
      .then((data) => {
        if (!active) return;
        setSource(data);
        setIsLoading(false);
      })
      .catch((err: ApiError) => {
        if (!active) return;
        setError(err);
        setIsLoading(false);
      });
    return () => { active = false; };
  }, [sourceId, loadAttempt]);

  if (!sourceId) {
    return <Navigate to="/" replace />;
  }

  if (isLoading) return <PageLoading label="Loading source details…" />;

  if (error) {
    if (error.status === 404) return <Navigate to="/404" replace />;
    return <PageLoadError title="Could not load this source" message={error.message} onRetry={() => setLoadAttempt(attempt => attempt + 1)} />;
  }

  if (!source) {
    return (
      <div {...stylex.props(layout.page)}>
        <div {...stylex.props(text.muted)}>Source not found</div>
      </div>
    );
  }

  return (
    <div {...stylex.props(layout.page, layout.narrow)}>
      <div {...stylex.props(layout.stack, styles.sections)}>
        <h1 {...stylex.props(text.page, styles.title)}>
          <img
            src={DB_LOGOS[source.type]}
            alt={`${source.type} logo`}
            {...stylex.props(styles.logo)}
          />
          <span {...stylex.props(text.anywhere, styles.titleText)}>{source.id}</span>
        </h1>

        <div {...stylex.props(card.base, card.padded)}>
          <h2 {...stylex.props(text.section, styles.sectionTitle)}>
            Connection Details
          </h2>
          <dl {...stylex.props(styles.fields)}>
            <Field label="Database type">{source.type}</Field>
            {source.host && <Field label="Host">{source.host}</Field>}
            {source.port && <Field label="Port">{source.port}</Field>}
            {source.database && <Field label="Database">{source.database}</Field>}
            {source.user && <Field label="User">{source.user}</Field>}
          </dl>
        </div>

        {source.ssh_tunnel?.enabled && (
          <div {...stylex.props(card.base, card.padded)}>
            <h2 {...stylex.props(text.section, styles.sectionTitle)}>
              SSH Tunnel
            </h2>
            <dl {...stylex.props(styles.fields)}>
              <div>
                <dt {...stylex.props(text.label, text.muted)}>Status</dt>
                <dd {...stylex.props(text.sm, styles.value)}>
                  <span {...stylex.props(text.xs, styles.badge)}>
                    Enabled
                  </span>
                </dd>
              </div>
              {source.ssh_tunnel.ssh_host && <Field label="SSH host">{source.ssh_tunnel.ssh_host}</Field>}
              {source.ssh_tunnel.ssh_port && <Field label="SSH port">{source.ssh_tunnel.ssh_port}</Field>}
              {source.ssh_tunnel.ssh_user && <Field label="SSH user">{source.ssh_tunnel.ssh_user}</Field>}
            </dl>
          </div>
        )}

        <div {...stylex.props(card.base, card.padded)}>
          <h2 {...stylex.props(text.section, styles.sectionTitle)}>
            Available tools
          </h2>
          {source.tools.length > 0 ? (
            <div>
              {source.tools.map((tool) => (
                <div key={tool.name} {...stylex.props(styles.tool)}>
                  <div {...stylex.props(layout.stack, styles.toolBody)}>
                    <div>
                      <div {...stylex.props(styles.toolHeading)}>
                        <div {...stylex.props(styles.toolName)}>
                          <h3 {...stylex.props(text.label, text.mono, text.anywhere, styles.toolNameText)}>
                            {tool.name}
                          </h3>
                          {tool.readonly && (
                            <Lock {...stylex.props(styles.lock)} aria-label="Read-only" />
                          )}
                        </div>
                      </div>
                      <div {...stylex.props(text.body, text.prose, text.pretty, text.anywhere, styles.description)}>
                        {tool.description}
                      </div>
                    </div>

                    {tool.parameters.length > 0 && (
                      <table role="table" aria-label={`${tool.name} parameters`} {...stylex.props(text.sm, styles.parameters)}>
                        <colgroup {...stylex.props(styles.columns)}>
                          <col {...stylex.props(styles.nameColumn)} />
                          <col {...stylex.props(styles.typeColumn)} />
                          <col {...stylex.props(styles.requirementColumn)} />
                          <col {...stylex.props(styles.descriptionColumn)} />
                        </colgroup>
                        <thead role="rowgroup" {...stylex.props(styles.parametersHead)}>
                          <tr role="row" {...stylex.props(styles.parametersHeadRow)}>
                            {['Name', 'Type', 'Requirement', 'Description'].map(label => (
                              <th key={label} role="columnheader" scope="col" {...stylex.props(text.caption, text.muted, styles.columnHeader)}>{label}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody role="rowgroup" {...stylex.props(styles.parametersBody)}>
                          {tool.parameters.map((param) => (
                            <tr key={param.name} role="row" {...stylex.props(styles.parameter)}>
                              <th role="rowheader" scope="row" {...stylex.props(text.mono, text.anywhere, styles.cell, styles.cellGap, styles.parameterName)}>{param.name}</th>
                              <td role="cell" {...stylex.props(text.caption, text.mono, text.muted, text.anywhere, styles.cell, styles.cellGap)}>{param.type}</td>
                              <td role="cell" {...stylex.props(text.caption, text.muted, styles.cell, styles.cellGap)}>{param.from ? 'Bound' : param.required ? 'Required' : 'Optional'}</td>
                              <td role="cell" {...stylex.props(text.anywhere, styles.cell, styles.parameterDescription)}>
                                {param.description || <span {...stylex.props(a11y.srOnly)}>No description</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div {...stylex.props(text.sm, text.muted)}>
              No tools available for this source
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
