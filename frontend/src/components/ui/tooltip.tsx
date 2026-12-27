import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { colors, elevation, motion, radius, surface } from '../../tokens.stylex';

const styles = stylex.create({
  positioner: {
    zIndex: 50,
    width: 'var(--positioner-width)',
    height: 'var(--positioner-height)',
    maxWidth: 'var(--available-width)',
  },
  popup: {
    position: 'relative',
    display: 'flex',
    width: 'var(--popup-width, auto)',
    height: 'var(--popup-height, auto)',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.popover,
    backgroundClip: surface.clip,
    color: colors.foreground,
    fontSize: '0.75rem',
    lineHeight: 1.5,
    textWrap: 'balance',
    boxShadow: elevation.floating,
    opacity: { default: null, ':is([data-starting-style], [data-ending-style])': 0 },
    transformOrigin: 'var(--transform-origin)',
    transitionProperty: 'opacity',
    transitionTimingFunction: motion.ease,
    transitionDuration: { default: motion.duration, ':is([data-instant])': '0s' },
    '::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      borderRadius: `calc(${radius.md} - 1px)`,
      boxShadow: surface.edge,
      pointerEvents: 'none',
    },
  },
  viewport: {
    position: 'relative',
    width: '100%',
    height: '100%',
    paddingInline: '0.5rem',
    paddingBlock: '0.25rem',
    overflow: 'clip',
  },
});

const TooltipProvider = TooltipPrimitive.Provider;

const Tooltip = TooltipPrimitive.Root;

function TooltipTrigger(props: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipPopup({
  sx,
  align = 'center',
  sideOffset = 4,
  side = 'top',
  children,
  ...props
}: Omit<TooltipPrimitive.Popup.Props, 'className' | 'style'> & {
  align?: TooltipPrimitive.Positioner.Props['align'];
  side?: TooltipPrimitive.Positioner.Props['side'];
  sideOffset?: TooltipPrimitive.Positioner.Props['sideOffset'];
  sx?: StyleXStyles;
}) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        data-slot="tooltip-positioner"
        side={side}
        sideOffset={sideOffset}
        {...stylex.props(styles.positioner)}
      >
        <TooltipPrimitive.Popup data-slot="tooltip-popup" {...props} {...stylex.props(styles.popup, sx)}>
          <TooltipPrimitive.Viewport data-slot="tooltip-viewport" {...stylex.props(styles.viewport)}>
            {children}
          </TooltipPrimitive.Viewport>
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { TooltipProvider, Tooltip, TooltipTrigger, TooltipPopup };
