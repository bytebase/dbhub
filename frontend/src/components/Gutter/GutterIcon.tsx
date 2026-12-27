import * as stylex from '@stylexjs/stylex';
import { Link, useLocation } from 'react-router-dom';
import { Tooltip, TooltipTrigger, TooltipPopup } from '../ui/tooltip';
import { focus, text, transition } from '../../styles';
import { colors, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  item: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    paddingInline: '0.5rem',
    paddingBlock: '0.375rem',
    borderRadius: radius.md,
    touchAction: 'manipulation',
  },
  collapsed: { justifyContent: 'center', minHeight: '2.75rem' },
  expanded: { justifyContent: 'flex-start', gap: '0.75rem', minHeight: size.target },
  active: { backgroundColor: colors.selection, color: colors.foreground },
  page: {
    backgroundColor: {
      default: null,
      ':hover': `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
    },
    color: { default: colors.mutedForeground, ':hover': colors.foreground },
  },
  external: {
    backgroundColor: {
      default: null,
      ':hover': `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
    },
    color: colors.brandAccent,
    textDecorationLine: { default: null, ':hover': 'underline' },
    textUnderlineOffset: '4px',
  },
});

interface GutterIconProps {
  icon: React.ReactNode;
  tooltip: string;
  to?: string;
  href?: string;
  expanded: boolean;
}

export default function GutterIcon({ icon, tooltip, to, href, expanded }: GutterIconProps) {
  const location = useLocation();
  const isActive = to ? location.pathname === to : false;
  const itemProps = stylex.props(
    styles.item,
    transition.colors,
    focus.ring,
    focus.inset,
    expanded ? styles.expanded : styles.collapsed,
    isActive ? styles.active : href ? styles.external : styles.page,
  );
  const content = <>
    <span aria-hidden="true">{icon}</span>
    {expanded && <span {...stylex.props(text.sm)}>{tooltip}</span>}
  </>;

  return (
    <Tooltip>
      <TooltipTrigger render={to ? (
        <Link to={to} aria-label={tooltip} aria-current={isActive ? 'page' : undefined} {...itemProps}>
          {content}
        </Link>
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer" aria-label={tooltip} {...itemProps}>
          {content}
        </a>
      )} />
      <TooltipPopup side="right" sideOffset={8}>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
