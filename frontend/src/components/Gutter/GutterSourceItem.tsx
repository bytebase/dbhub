import * as stylex from '@stylexjs/stylex';
import { Link, useParams } from 'react-router-dom';
import { sourcePath } from '../../lib/routes';
import { Tooltip, TooltipTrigger, TooltipPopup } from '../ui/tooltip';
import { DB_LOGOS } from '../../lib/db-logos';
import type { DataSource } from '../../types/datasource';
import Identifier from '../Identifier';
import { focus, text, transition } from '../../styles';
import { colors, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  item: {
    display: 'flex',
    // The list is a flex column that scrolls. Without this an item gives up
    // height before the list overflows, and the name is what it gives up.
    flexShrink: 0,
    alignItems: 'center',
    width: '100%',
    borderRadius: radius.md,
    touchAction: 'manipulation',
  },
  collapsed: {
    flexDirection: 'column',
    justifyContent: 'center',
    gap: '0.375rem',
    minHeight: '2.75rem',
    padding: '0.5rem',
  },
  expanded: {
    justifyContent: 'flex-start',
    gap: '0.75rem',
    minHeight: size.target,
    paddingInline: '0.5rem',
    paddingBlock: '0.375rem',
  },
  active: { backgroundColor: colors.selection, color: colors.foreground },
  inactive: {
    backgroundColor: {
      default: null,
      ':hover': `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
    },
  },
  logo: { flexShrink: 0 },
  logoCollapsed: { width: '1.5rem', height: '1.5rem' },
  logoExpanded: { width: '1.25rem', height: '1.25rem' },
  nameCollapsed: {
    display: '-webkit-box',
    width: '100%',
    overflow: 'hidden',
    textAlign: 'center',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
  },
  nameExpanded: { minWidth: 0, textAlign: 'start' },
  nameActive: { color: colors.foreground },
  tooltip: { maxWidth: '16rem' },
});

interface GutterSourceItemProps {
  source: DataSource;
  expanded: boolean;
}

export default function GutterSourceItem({ source, expanded }: GutterSourceItemProps) {
  const { sourceId } = useParams<{ sourceId: string }>();
  const isActive = sourceId === source.id;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to={sourcePath(source.id)}
            aria-label={source.id}
            aria-current={isActive ? 'location' : undefined}
            {...stylex.props(
              styles.item,
              transition.colors,
              focus.ring,
              focus.inset,
              expanded ? styles.expanded : styles.collapsed,
              isActive ? styles.active : styles.inactive,
            )}
          >
            <img
              src={DB_LOGOS[source.type]}
              alt=""
              width={24}
              height={24}
              {...stylex.props(styles.logo, expanded ? styles.logoExpanded : styles.logoCollapsed)}
            />
            <span {...stylex.props(
              text.anywhere,
              expanded ? [text.sm, styles.nameExpanded] : [text.xs, styles.nameCollapsed],
              isActive ? styles.nameActive : text.muted,
            )}>
              <Identifier>{source.id}</Identifier>
            </span>
          </Link>
        }
      />
      <TooltipPopup side="right" sideOffset={8} sx={[text.anywhere, styles.tooltip]}>
        {source.id}
      </TooltipPopup>
    </Tooltip>
  );
}
