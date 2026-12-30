import { Dialog as SheetPrimitive } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { colors, elevation, media, motion, surface } from '../../tokens.stylex';

const styles = stylex.create({
  backdrop: {
    position: 'fixed',
    inset: 0,
    zIndex: 50,
    backgroundColor: 'oklch(0 0 0 / 0.32)',
    backdropFilter: 'blur(8px)',
    opacity: { default: null, ':is([data-starting-style], [data-ending-style])': 0 },
    transitionProperty: 'opacity',
    transitionTimingFunction: motion.ease,
    transitionDuration: '200ms',
  },
  viewport: {
    display: 'flex',
    justifyContent: 'flex-start',
    position: 'fixed',
    inset: 0,
    zIndex: 50,
  },
  popup: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    width: 'min(24rem, 100%)',
    borderInlineEndWidth: '1px',
    translate: { default: null, ':is([data-starting-style], [data-ending-style])': '-2rem 0' },
    minWidth: 0,
    minHeight: 0,
    maxHeight: '100%',
    borderColor: colors.border,
    backgroundColor: colors.popover,
    backgroundClip: surface.clip,
    color: colors.foreground,
    boxShadow: elevation.floating,
    opacity: { default: null, ':is([data-starting-style], [data-ending-style])': 0 },
    transitionProperty: 'opacity, translate',
    transitionTimingFunction: motion.easeInOut,
    transitionDuration: '200ms',
    willChange: 'transform',
    '::before': {
      content: '""',
      display: { default: null, [media.belowSm]: 'none' },
      position: 'absolute',
      inset: 0,
      boxShadow: surface.edge,
      pointerEvents: 'none',
    },
  },
  title: {
    fontSize: '1.25rem',
    lineHeight: 1,
  },
});

const Sheet = SheetPrimitive.Root;

function SheetTrigger(props: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose(props: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPopup(props: Omit<SheetPrimitive.Popup.Props, 'className' | 'style'>) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Backdrop data-slot="sheet-backdrop" {...stylex.props(styles.backdrop)} />
      <SheetPrimitive.Viewport data-slot="sheet-viewport" {...stylex.props(styles.viewport)}>
        <SheetPrimitive.Popup data-slot="sheet-popup" {...props} {...stylex.props(styles.popup)} />
      </SheetPrimitive.Viewport>
    </SheetPrimitive.Portal>
  );
}

function SheetTitle({
  sx,
  ...props
}: Omit<SheetPrimitive.Title.Props, 'className' | 'style'> & { sx?: StyleXStyles }) {
  return <SheetPrimitive.Title data-slot="sheet-title" {...props} {...stylex.props(styles.title, sx)} />;
}

export { Sheet, SheetTrigger, SheetClose, SheetPopup, SheetTitle };
