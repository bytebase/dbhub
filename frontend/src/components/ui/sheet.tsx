import { Dialog as SheetPrimitive } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { XIcon } from 'lucide-react';
import { colors, elevation, media, motion, surface } from '../../tokens.stylex';
import { Button } from './button';

type Side = 'right' | 'left' | 'top' | 'bottom';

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
    position: 'fixed',
    inset: 0,
    zIndex: 50,
  },
  popup: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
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
  close: {
    position: 'absolute',
    insetInlineEnd: '0.5rem',
    top: '0.5rem',
  },
  title: {
    fontSize: '1.25rem',
    lineHeight: 1,
  },
});

const viewportSides = stylex.create({
  bottom: { display: 'grid', gridTemplateRows: '1fr auto', paddingTop: '3rem' },
  top: { display: 'grid', gridTemplateRows: 'auto 1fr', paddingBottom: '3rem' },
  left: { display: 'flex', justifyContent: 'flex-start' },
  right: { display: 'flex', justifyContent: 'flex-end' },
});

const popupSides = stylex.create({
  bottom: {
    gridRowStart: 2,
    borderTopWidth: '1px',
    translate: { default: null, ':is([data-starting-style], [data-ending-style])': '0 2rem' },
  },
  top: {
    borderBottomWidth: '1px',
    translate: { default: null, ':is([data-starting-style], [data-ending-style])': '0 -2rem' },
  },
  left: {
    width: 'calc(100% - 3rem)',
    maxWidth: '28rem',
    borderInlineEndWidth: '1px',
    translate: { default: null, ':is([data-starting-style], [data-ending-style])': '-2rem 0' },
  },
  right: {
    width: 'calc(100% - 3rem)',
    maxWidth: '28rem',
    borderInlineStartWidth: '1px',
    translate: { default: null, ':is([data-starting-style], [data-ending-style])': '2rem 0' },
  },
});

const Sheet = SheetPrimitive.Root;

function SheetTrigger(props: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose(props: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPopup({
  sx,
  children,
  showCloseButton = true,
  side = 'right',
  ...props
}: Omit<SheetPrimitive.Popup.Props, 'className' | 'style'> & {
  showCloseButton?: boolean;
  side?: Side;
  sx?: StyleXStyles;
}) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Backdrop data-slot="sheet-backdrop" {...stylex.props(styles.backdrop)} />
      <SheetPrimitive.Viewport data-slot="sheet-viewport" {...stylex.props(styles.viewport, viewportSides[side])}>
        <SheetPrimitive.Popup
          data-slot="sheet-popup"
          {...props}
          {...stylex.props(styles.popup, popupSides[side], sx)}
        >
          {children}
          {showCloseButton && (
            <SheetPrimitive.Close
              aria-label="Close"
              render={<Button size="icon" variant="ghost" sx={styles.close} />}
            >
              <XIcon />
            </SheetPrimitive.Close>
          )}
        </SheetPrimitive.Popup>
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
