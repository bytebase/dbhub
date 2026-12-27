import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { Button } from '../ui/button';
import { TooltipProvider } from '../ui/tooltip';
import GutterIcon from './GutterIcon';
import GutterSourceItem from './GutterSourceItem';
import ActivityIcon from '../icons/ActivityIcon';
import HelpIcon from '../icons/HelpIcon';
import type { DataSource } from '../../types/datasource';
import { layout } from '../../styles';
import { colors, media, size } from '../../tokens.stylex';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    minHeight: 0,
    borderInlineEndWidth: size.hairline,
    backgroundColor: colors.sidebar,
  },
  // Next to the sidebar, the divider between the two panes is the fainter one.
  besideSidebar: { borderColor: colors.borderSubtle },
  collapsed: { width: '5rem' },
  expanded: { width: '14rem' },
  toggleRow: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    height: '4rem',
    paddingInline: '0.5rem',
    borderBottomWidth: size.hairline,
    borderColor: colors.borderSubtle,
  },
  toggleRowExpanded: { justifyContent: 'flex-end' },
  toggle: {
    width: { default: size.target, [media.sm]: size.targetCompact },
    height: { default: size.target, [media.sm]: size.targetCompact },
  },
  sources: {
    flex: '1 1 0%',
    gap: '0.25rem',
    minHeight: 0,
    padding: '0.5rem',
    overflowY: 'auto',
  },
  links: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    gap: '0.25rem',
    padding: '0.5rem',
    borderTopWidth: size.hairline,
    borderColor: colors.borderSubtle,
  },
});

interface GutterProps {
  sources: DataSource[];
  hasSidebar?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

export default function Gutter({ sources, hasSidebar = false, expanded = false, onToggleExpanded }: GutterProps) {
  const sourceNavigationId = useId();
  const toggleLabel = expanded ? 'Collapse navigation' : 'Expand navigation';

  return (
    <TooltipProvider delay={300}>
      <aside
        {...stylex.props(styles.root, hasSidebar && styles.besideSidebar, expanded ? styles.expanded : styles.collapsed)}
        aria-label="Main navigation"
      >
        {onToggleExpanded && (
          <div {...stylex.props(styles.toggleRow, expanded && styles.toggleRowExpanded)}>
            <Button variant="ghost" size="icon" sx={styles.toggle}
              aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded}
              aria-controls={sourceNavigationId} onClick={onToggleExpanded}>
              {expanded ? <PanelLeftClose aria-hidden="true" /> : <PanelLeftOpen aria-hidden="true" />}
            </Button>
          </div>
        )}
        <nav id={sourceNavigationId} aria-label="Data sources" {...stylex.props(layout.stack, styles.sources)}>
          {sources.map((source) => (
            <GutterSourceItem key={source.id} source={source} expanded={expanded} />
          ))}
        </nav>
        <div {...stylex.props(styles.links)}>
          <GutterIcon icon={<ActivityIcon />} to="/requests" tooltip="Requests" expanded={expanded} />
          <GutterIcon icon={<HelpIcon />} href="https://dbhub.ai" tooltip="Help" expanded={expanded} />
        </div>
      </aside>
    </TooltipProvider>
  );
}
