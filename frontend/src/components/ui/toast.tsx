import { Toast } from '@base-ui/react/toast';
import * as stylex from '@stylexjs/stylex';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { colors, elevation, media, motion, radius, surface } from '../../tokens.stylex';
import { Button } from './button';

const toastManager = Toast.createToastManager();

const TOAST_ICONS = {
  error: CircleAlertIcon,
  info: InfoIcon,
  loading: LoaderCircleIcon,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
} as const;

type ToastType = keyof typeof TOAST_ICONS;

type ToastPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

const spin = stylex.keyframes({
  to: { transform: 'rotate(360deg)' },
});

// Base UI sets the `--toast-*` properties on each toast: its index in the
// stack, its height, its offset when the stack is expanded, and how far it has
// been swiped.
const styles = stylex.create({
  viewport: {
    '--toast-inset': { default: '1rem', [media.sm]: '2rem' },
    position: 'fixed',
    zIndex: 50,
    display: 'flex',
    width: 'calc(100% - var(--toast-inset) * 2)',
    maxWidth: '22.5rem',
    marginInline: 'auto',
  },
  root: {
    '--toast-calc-height': 'var(--toast-frontmost-height, var(--toast-height))',
    '--toast-gap': '0.75rem',
    '--toast-peek': '0.75rem',
    '--toast-scale': 'calc(max(0, 1 - (var(--toast-index) * 0.1)))',
    '--toast-shrink': 'calc(1 - var(--toast-scale))',
    position: 'absolute',
    zIndex: 'calc(9999 - var(--toast-index))',
    width: '100%',
    height: { default: 'var(--toast-calc-height)', ':is([data-expanded])': 'var(--toast-height)' },
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.popover,
    backgroundClip: surface.clip,
    color: colors.foreground,
    boxShadow: elevation.floating,
    opacity: { default: null, ':is([data-limited], [data-ending-style])': 0 },
    userSelect: 'none',
    transition: 'transform 0.5s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.5s, height 0.15s',
    '::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      borderRadius: `calc(${radius.lg} - 1px)`,
      boxShadow: surface.edge,
      pointerEvents: 'none',
    },
    // Fills the gap to the next toast, so the stack stays hovered across it.
    '::after': {
      content: '""',
      position: 'absolute',
      left: 0,
      width: '100%',
      height: 'calc(var(--toast-gap) + 1px)',
    },
  },
  content: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.375rem',
    paddingInline: '0.875rem',
    paddingBlock: '0.75rem',
    overflow: 'hidden',
    fontSize: '0.875rem',
    lineHeight: 1.5,
    // A toast behind the front one shows its content only when the stack is expanded.
    opacity: { default: null, ':is([data-behind]):not([data-expanded])': 0 },
    pointerEvents: { default: 'auto', ':is([data-behind])': 'none' },
    transitionProperty: 'opacity',
    transitionTimingFunction: motion.ease,
    transitionDuration: '250ms',
  },
  body: { display: 'flex', gap: '0.5rem' },
  icon: { flexShrink: 0, width: '1rem', height: '1lh', pointerEvents: 'none' },
  message: { display: 'flex', flexDirection: 'column', gap: '0.125rem' },
  title: { fontWeight: 500 },
  description: { color: colors.mutedForeground },
});

// The selectors below are mutually exclusive, so their order does not matter.
const EXPANDED = ':is([data-expanded]):not([data-starting-style]):not([data-ending-style])';
const STARTING = ':is([data-starting-style])';
const ENDING = ':is([data-ending-style]):not([data-limited]):not([data-swipe-direction])';
const SWIPED_LEFT = ':is([data-ending-style][data-swipe-direction="left"])';
const SWIPED_RIGHT = ':is([data-ending-style][data-swipe-direction="right"])';
const SWIPED_UP = ':is([data-ending-style][data-swipe-direction="up"])';
const SWIPED_DOWN = ':is([data-ending-style][data-swipe-direction="down"])';

const vertical = stylex.create({
  top: {
    '--toast-calc-offset-y':
      'calc(var(--toast-offset-y) + var(--toast-index) * var(--toast-gap) + var(--toast-swipe-movement-y))',
    top: 0,
    bottom: 'auto',
    transformOrigin: 'top',
    transform: {
      default:
        'translateX(var(--toast-swipe-movement-x)) translateY(calc(var(--toast-swipe-movement-y) + (var(--toast-index) * var(--toast-peek)) + (var(--toast-shrink) * var(--toast-calc-height)))) scale(var(--toast-scale))',
      [EXPANDED]: 'translateX(var(--toast-swipe-movement-x)) translateY(var(--toast-calc-offset-y))',
      [STARTING]: 'translateY(calc(-100% - var(--toast-inset)))',
      [ENDING]: 'translateY(calc(100% + var(--toast-inset)))',
      [SWIPED_LEFT]:
        'translateX(calc(var(--toast-swipe-movement-x) - 100% - var(--toast-inset))) translateY(var(--toast-calc-offset-y))',
      [SWIPED_RIGHT]:
        'translateX(calc(var(--toast-swipe-movement-x) + 100% + var(--toast-inset))) translateY(var(--toast-calc-offset-y))',
      [SWIPED_UP]: 'translateY(calc(var(--toast-swipe-movement-y) - 100% - var(--toast-inset)))',
      [SWIPED_DOWN]: 'translateY(calc(var(--toast-swipe-movement-y) + 100% + var(--toast-inset)))',
    },
    '::after': { top: '100%' },
  },
  bottom: {
    '--toast-calc-offset-y':
      'calc(var(--toast-offset-y) * -1 + var(--toast-index) * var(--toast-gap) * -1 + var(--toast-swipe-movement-y))',
    top: 'auto',
    bottom: 0,
    transformOrigin: 'bottom',
    transform: {
      default:
        'translateX(var(--toast-swipe-movement-x)) translateY(calc(var(--toast-swipe-movement-y) - (var(--toast-index) * var(--toast-peek)) - (var(--toast-shrink) * var(--toast-calc-height)))) scale(var(--toast-scale))',
      [EXPANDED]: 'translateX(var(--toast-swipe-movement-x)) translateY(var(--toast-calc-offset-y))',
      [STARTING]: 'translateY(calc(100% + var(--toast-inset)))',
      [ENDING]: 'translateY(calc(100% + var(--toast-inset)))',
      [SWIPED_LEFT]:
        'translateX(calc(var(--toast-swipe-movement-x) - 100% - var(--toast-inset))) translateY(var(--toast-calc-offset-y))',
      [SWIPED_RIGHT]:
        'translateX(calc(var(--toast-swipe-movement-x) + 100% + var(--toast-inset))) translateY(var(--toast-calc-offset-y))',
      [SWIPED_UP]: 'translateY(calc(var(--toast-swipe-movement-y) - 100% - var(--toast-inset)))',
      [SWIPED_DOWN]: 'translateY(calc(var(--toast-swipe-movement-y) + 100% + var(--toast-inset)))',
    },
    '::after': { bottom: '100%' },
  },
});

const viewportVertical = stylex.create({
  top: { top: 'var(--toast-inset)' },
  bottom: { bottom: 'var(--toast-inset)' },
});

const viewportHorizontal = stylex.create({
  left: { left: 'var(--toast-inset)' },
  right: { right: 'var(--toast-inset)' },
  center: { left: '50%', translate: '-50% 0' },
});

const horizontal = stylex.create({
  left: { right: 'auto', left: 0 },
  right: { right: 0, left: 'auto' },
  center: { right: 0, left: 0 },
});

const iconTypes = stylex.create({
  error: { color: colors.destructive },
  info: { color: colors.info },
  success: { color: colors.success },
  warning: { color: colors.warning },
  loading: {
    opacity: 0.8,
    animationName: spin,
    animationDuration: '1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
});

interface ToastProviderProps extends Toast.Provider.Props {
  position?: ToastPosition;
}

function ToastProvider({ children, position = 'bottom-right', ...props }: ToastProviderProps) {
  return (
    <Toast.Provider toastManager={toastManager} {...props}>
      {children}
      <Toasts position={position} />
    </Toast.Provider>
  );
}

function Toasts({ position }: { position: ToastPosition }) {
  const { toasts } = Toast.useToastManager();
  const [side, align] = position.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right'];
  const swipeVertical = side === 'top' ? 'up' : 'down';

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        data-position={position}
        data-slot="toast-viewport"
        {...stylex.props(styles.viewport, viewportVertical[side], viewportHorizontal[align])}
      >
        {toasts.map((toast) => {
          const type = toast.type && toast.type in TOAST_ICONS ? (toast.type as ToastType) : null;
          const Icon = type ? TOAST_ICONS[type] : null;

          return (
            <Toast.Root
              data-position={position}
              key={toast.id}
              swipeDirection={align === 'center' ? [swipeVertical] : [align, swipeVertical]}
              toast={toast}
              {...stylex.props(styles.root, vertical[side], horizontal[align])}
            >
              <Toast.Content {...stylex.props(styles.content)}>
                <div {...stylex.props(styles.body)}>
                  {Icon && type && (
                    <div data-slot="toast-icon">
                      <Icon {...stylex.props(styles.icon, iconTypes[type])} />
                    </div>
                  )}
                  <div {...stylex.props(styles.message)}>
                    <Toast.Title data-slot="toast-title" {...stylex.props(styles.title)} />
                    <Toast.Description data-slot="toast-description" {...stylex.props(styles.description)} />
                  </div>
                </div>
                {toast.actionProps && (
                  <Toast.Action data-slot="toast-action" render={<Button size="xs" />}>
                    {toast.actionProps.children}
                  </Toast.Action>
                )}
              </Toast.Content>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

export { ToastProvider, type ToastPosition, toastManager };
