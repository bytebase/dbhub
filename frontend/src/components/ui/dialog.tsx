import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { XIcon } from 'lucide-react';
import { colors, elevation, media, motion, radius } from '../../tokens.stylex';
import { Button } from './button';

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
    display: 'grid',
    gridTemplateRows: '1fr auto 3fr',
    justifyItems: 'center',
    padding: '1rem',
  },
  viewportBottomStick: {
    gridTemplateRows: { default: '1fr auto 3fr', [media.belowSm]: '1fr auto' },
    paddingTop: { default: '1rem', [media.belowSm]: '3rem' },
  },
  // `--nested-dialogs` is the number of dialogs open above this one.
  popup: {
    position: 'relative',
    gridRowStart: 2,
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    minWidth: 0,
    maxWidth: '32rem',
    minHeight: 0,
    maxHeight: '100%',
    borderRadius: radius.xl,
    backgroundColor: colors.popover,
    color: colors.foreground,
    boxShadow: elevation.floating,
    opacity: {
      default: 'calc(1 - 0.1 * var(--nested-dialogs))',
      ':is([data-starting-style], [data-ending-style])': 0,
    },
    scale: {
      default: 'calc(1 - 0.1 * var(--nested-dialogs))',
      ':is([data-starting-style], [data-ending-style])': 0.98,
    },
    translate: {
      default: '0 calc(-1.25rem * var(--nested-dialogs))',
      ':is([data-nested]):is([data-starting-style], [data-ending-style])': '0 2rem',
    },
    transformOrigin: { default: null, ':is([data-nested-dialog-open])': 'top' },
    transitionProperty: 'scale, opacity, translate',
    transitionTimingFunction: motion.easeInOut,
    transitionDuration: '200ms',
    willChange: 'transform',
  },
  // On a phone the dialog is a sheet attached to the bottom edge, and slides in.
  popupBottomStick: {
    borderRadius: { default: radius.xl, [media.belowSm]: 0 },
    opacity: {
      default: 'calc(1 - 0.1 * var(--nested-dialogs))',
      ':is([data-starting-style], [data-ending-style])': 0,
      [media.belowSm]: 'calc(1 - min(var(--nested-dialogs), 1))',
    },
    translate: {
      default: '0 calc(-1.25rem * var(--nested-dialogs))',
      ':is([data-nested]):is([data-starting-style], [data-ending-style])': '0 2rem',
      [media.belowSm]: {
        default: null,
        ':is([data-starting-style], [data-ending-style])': '0 1rem',
      },
    },
  },
  close: {
    position: 'absolute',
    insetInlineEnd: '0.5rem',
    top: '0.5rem',
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    padding: '1.5rem',
    paddingBottom: { default: '1.5rem', [media.belowSm]: '1rem' },
  },
  footer: {
    display: 'flex',
    flexDirection: { default: 'column-reverse', [media.sm]: 'row' },
    justifyContent: { default: null, [media.sm]: 'flex-end' },
    gap: '0.5rem',
    paddingInline: '1.5rem',
    borderEndStartRadius: { default: null, [media.sm]: `calc(${radius.xl} - 1px)` },
    borderEndEndRadius: { default: null, [media.sm]: `calc(${radius.xl} - 1px)` },
  },
  footerDefault: {
    paddingBlock: '1rem',
    borderTopWidth: '1px',
    borderTopColor: colors.border,
    backgroundColor: `color-mix(in oklab, ${colors.muted} 50%, transparent)`,
  },
  footerBare: {
    paddingTop: '1rem',
    paddingBottom: '1.5rem',
  },
  title: {
    fontSize: '1.25rem',
    lineHeight: 1,
  },
  description: {
    color: colors.mutedForeground,
    fontSize: '0.875rem',
    lineHeight: 1.5,
  },
});

const Dialog = DialogPrimitive.Root;

function DialogTrigger(props: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogClose(props: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogPopup({
  sx,
  children,
  showCloseButton = true,
  bottomStickOnMobile = true,
  ...props
}: Omit<DialogPrimitive.Popup.Props, 'className' | 'style'> & {
  showCloseButton?: boolean;
  bottomStickOnMobile?: boolean;
  sx?: StyleXStyles;
}) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop data-slot="dialog-backdrop" {...stylex.props(styles.backdrop)} />
      <DialogPrimitive.Viewport
        data-slot="dialog-viewport"
        {...stylex.props(styles.viewport, bottomStickOnMobile && styles.viewportBottomStick)}
      >
        <DialogPrimitive.Popup
          data-slot="dialog-popup"
          {...props}
          {...stylex.props(styles.popup, bottomStickOnMobile && styles.popupBottomStick, sx)}
        >
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close
              aria-label="Close"
              render={<Button size="icon" variant="ghost" sx={styles.close} />}
            >
              <XIcon />
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Viewport>
    </DialogPrimitive.Portal>
  );
}

function DialogHeader({ children }: { children: React.ReactNode }) {
  return (
    <div data-slot="dialog-header" {...stylex.props(styles.header)}>
      {children}
    </div>
  );
}

function DialogFooter({
  sx,
  variant = 'default',
  children,
}: {
  variant?: 'default' | 'bare';
  sx?: StyleXStyles;
  children: React.ReactNode;
}) {
  return (
    <div
      data-slot="dialog-footer"
      {...stylex.props(styles.footer, variant === 'default' ? styles.footerDefault : styles.footerBare, sx)}
    >
      {children}
    </div>
  );
}

function DialogTitle({
  sx,
  ...props
}: Omit<DialogPrimitive.Title.Props, 'className' | 'style'> & { sx?: StyleXStyles }) {
  return <DialogPrimitive.Title data-slot="dialog-title" {...props} {...stylex.props(styles.title, sx)} />;
}

function DialogDescription({
  sx,
  ...props
}: Omit<DialogPrimitive.Description.Props, 'className' | 'style'> & { sx?: StyleXStyles }) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      {...props}
      {...stylex.props(styles.description, sx)}
    />
  );
}

export {
  Dialog,
  DialogTrigger,
  DialogClose,
  DialogPopup,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
