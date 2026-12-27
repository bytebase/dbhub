import * as stylex from '@stylexjs/stylex';
import { Link, useParams } from 'react-router-dom';
import { PanelsTopLeft } from 'lucide-react';
import type { DataSource } from '../../types/datasource';
import LockIcon from '../icons/LockIcon';
import Identifier from '../Identifier';
import { focus, layout, text, transition } from '../../styles';
import { colors, media, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flex: { default: '1 1 0%', [media.md]: 'none' },
    width: { default: null, [media.md]: '16rem' },
    minWidth: 0,
    minHeight: 0,
    borderInlineEndWidth: size.hairline,
    backgroundColor: colors.sidebar,
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    justifyContent: 'center',
    height: '4rem',
    paddingInline: '1.5rem',
    borderBottomWidth: size.hairline,
    borderColor: colors.borderSubtle,
  },
  placeholder: {
    backgroundColor: `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
  },
  headerPlaceholder: { width: '75%', height: '1.25rem', borderRadius: radius.sm },
  itemPlaceholder: { height: size.target, borderRadius: radius.md },
  nav: {
    flex: '1 1 0%',
    minHeight: 0,
    paddingInline: '0.75rem',
    paddingTop: '0.75rem',
    paddingBottom: '1rem',
    overflowY: 'auto',
  },
  loading: { gap: '0.75rem', paddingBlock: '1rem' },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    minHeight: size.target,
    paddingInline: '0.75rem',
    paddingBlock: '0.375rem',
    borderRadius: radius.md,
    touchAction: 'manipulation',
  },
  selected: { backgroundColor: colors.selection, color: colors.foreground },
  unselected: {
    backgroundColor: {
      default: null,
      ':hover': `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
    },
    color: { default: colors.mutedForeground, ':hover': colors.foreground },
  },
  overviewIcon: { flexShrink: 0, width: '1rem', height: '1rem' },
  toolsHeading: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: '1rem',
    marginBottom: '0.5rem',
    paddingInline: '0.75rem',
  },
  toolsTitle: { fontWeight: 500 },
  tools: { gap: '0.25rem' },
  lockSlot: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '1rem',
    height: '1rem',
  },
  lock: { width: '0.875rem', height: '0.875rem' },
  toolName: { flex: '1 1 0%', minWidth: 0 },
  note: { paddingInline: '0.75rem' },
  empty: { paddingBlock: '1rem' },
});

interface SidebarProps {
  sources: DataSource[];
  isLoading: boolean;
}

export default function Sidebar({ sources, isLoading }: SidebarProps) {
  const { sourceId, toolName } = useParams<{ sourceId: string; toolName: string }>();
  const currentSource = sources.find((s) => s.id === sourceId);
  const tools = currentSource?.tools.filter((tool) => tool.name !== 'search_objects') ?? [];
  const item = [styles.item, text.sm, transition.colors, focus.ring, focus.inset];

  return (
    <aside {...stylex.props(styles.root)} aria-label="Tools sidebar">
      <div {...stylex.props(styles.header)}>
        {isLoading ? <div {...stylex.props(styles.placeholder, styles.headerPlaceholder)} aria-hidden="true" /> : currentSource ? <>
          <p {...stylex.props(text.label, text.truncate)} title={currentSource.id}>{currentSource.id}</p>
          <p {...stylex.props(text.caption, text.muted)}>{currentSource.type}</p>
        </> : <p {...stylex.props(text.label)}>Sources</p>}
      </div>
      <nav {...stylex.props(styles.nav)} aria-label="Source and tools">
        {isLoading ? (
          <div {...stylex.props(layout.stack, styles.loading)} role="status" aria-label="Loading tools">
            <div {...stylex.props(styles.placeholder, styles.itemPlaceholder)} />
            <div {...stylex.props(styles.placeholder, styles.itemPlaceholder)} />
          </div>
        ) : currentSource ? (
          <>
            <Link
              to={`/source/${currentSource.id}`}
              aria-current={!toolName ? 'page' : undefined}
              {...stylex.props(item, !toolName ? styles.selected : styles.unselected)}
            >
              <PanelsTopLeft {...stylex.props(styles.overviewIcon)} aria-hidden="true" />
              Overview
            </Link>
            <div {...stylex.props(styles.toolsHeading)}>
              <h2 {...stylex.props(text.caption, text.muted, styles.toolsTitle)}>Tools</h2>
              <span {...stylex.props(text.caption, text.muted, text.tabular)}>{tools.length}</span>
            </div>
            <div {...stylex.props(layout.stack, styles.tools)}>
              {tools.map((tool) => (
                <Link
                  key={tool.name}
                  to={`/source/${currentSource.id}/tool/${tool.name}`}
                  aria-label={`${tool.name}${tool.readonly ? ' (read-only)' : ''}`}
                  aria-current={toolName === tool.name ? 'page' : undefined}
                  {...stylex.props(item, toolName === tool.name ? styles.selected : styles.unselected)}
                >
                  <span aria-hidden="true" {...stylex.props(styles.lockSlot)}>
                    {tool.readonly && <LockIcon sx={styles.lock} />}
                  </span>
                  <span {...stylex.props(text.sm, text.mono, text.anywhere, styles.toolName)}><Identifier>{tool.name}</Identifier></span>
                </Link>
              ))}
              {tools.length === 0 && (
                <p {...stylex.props(text.caption, text.muted, text.pretty, styles.note)}>No tools configured for this source.</p>
              )}
            </div>
          </>
        ) : (
          <p {...stylex.props(text.sm, text.muted, text.pretty, styles.note, styles.empty)}>Select a source to browse its tools.</p>
        )}
      </nav>
    </aside>
  );
}
