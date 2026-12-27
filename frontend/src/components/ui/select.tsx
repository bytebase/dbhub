import { Select as SelectPrimitive } from '@base-ui/react/select';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { Check, ChevronsUpDown } from 'lucide-react';
import { colors, elevation, media, motion, radius, size, surface } from '../../tokens.stylex';

const styles = stylex.create({
  trigger: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.5rem',
    width: '100%',
    minWidth: 0,
    minHeight: { default: '2.125rem', [media.sm]: '1.875rem' },
    paddingInline: 'calc(0.75rem - 1px)',
    borderWidth: '1px',
    borderColor: {
      default: colors.input,
      ':is([aria-invalid="true"])': `color-mix(in oklab, ${colors.destructive} 36%, transparent)`,
      ':focus-visible': {
        default: colors.ring,
        ':is([aria-invalid="true"])': `color-mix(in oklab, ${colors.destructive} 64%, transparent)`,
      },
    },
    borderRadius: radius.lg,
    backgroundColor: { default: colors.background, ':is([data-disabled])': colors.disabled },
    backgroundClip: surface.clip,
    color: { default: colors.foreground, ':is([data-disabled])': colors.disabledForeground },
    fontSize: { default: '1rem', [media.sm]: '0.875rem' },
    lineHeight: 1.5,
    textAlign: 'start',
    cursor: { default: 'pointer', ':is([data-disabled])': 'default' },
    userSelect: 'none',
    outlineStyle: 'none',
    boxShadow: {
      default: null,
      ':focus-visible': {
        default: `0 0 0 3px color-mix(in oklab, ${colors.ring} 24%, transparent)`,
        ':is([aria-invalid="true"])': `0 0 0 3px color-mix(in oklab, ${colors.destructive} 16%, transparent)`,
      },
    },
    transitionProperty: 'box-shadow',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
  },
  value: {
    flex: '1 1 0%',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: { default: null, ':is([data-placeholder])': colors.mutedForeground },
  },
  icon: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    color: colors.mutedForeground,
  },
  chevron: {
    width: '1rem',
    height: '1rem',
  },
  positioner: {
    zIndex: 50,
    outlineStyle: 'none',
    userSelect: 'none',
  },
  popup: {
    position: 'relative',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.popover,
    backgroundClip: surface.clip,
    color: colors.foreground,
    boxShadow: elevation.floating,
    transformOrigin: 'var(--transform-origin)',
    opacity: { default: null, ':is([data-starting-style], [data-ending-style])': 0 },
    scale: { default: null, ':is([data-starting-style], [data-ending-style])': 0.98 },
    transitionProperty: 'opacity, scale',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
    '::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      borderRadius: `calc(${radius.lg} - 1px)`,
      boxShadow: surface.edge,
      pointerEvents: 'none',
    },
  },
  list: {
    position: 'relative',
    maxHeight: 'var(--available-height)',
    minWidth: 'var(--anchor-width)',
    padding: '0.25rem',
    overflowY: 'auto',
  },
  item: {
    display: 'grid',
    gridTemplateColumns: '1rem 1fr',
    alignItems: 'center',
    gap: '0.5rem',
    minHeight: size.targetCompact,
    paddingBlock: '0.25rem',
    paddingInlineStart: '0.5rem',
    paddingInlineEnd: '0.75rem',
    borderRadius: radius.sm,
    backgroundColor: { default: null, ':is([data-highlighted])': colors.accent },
    color: { default: colors.foreground, ':is([data-disabled])': colors.disabledForeground },
    fontSize: { default: '1rem', [media.sm]: '0.875rem' },
    lineHeight: 1.5,
    outlineStyle: 'none',
    cursor: { default: 'pointer', ':is([data-disabled])': 'default' },
    userSelect: 'none',
  },
  itemIndicator: {
    display: 'inline-flex',
    gridColumnStart: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  check: {
    width: '0.875rem',
    height: '0.875rem',
  },
  itemText: {
    gridColumnStart: 2,
    minWidth: 0,
  },
});

const Select = SelectPrimitive.Root;

function SelectTrigger({
  sx,
  children,
  ...props
}: Omit<SelectPrimitive.Trigger.Props, 'className' | 'style'> & {
  sx?: StyleXStyles;
}) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      {...props}
      {...stylex.props(styles.trigger, sx)}
    >
      {children}
      <SelectPrimitive.Icon data-slot="select-icon" {...stylex.props(styles.icon)}>
        <ChevronsUpDown aria-hidden="true" {...stylex.props(styles.chevron)} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

function SelectValue({
  sx,
  ...props
}: Omit<SelectPrimitive.Value.Props, 'className' | 'style'> & {
  sx?: StyleXStyles;
}) {
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      {...props}
      {...stylex.props(styles.value, sx)}
    />
  );
}

function SelectPopup({
  sx,
  children,
  sideOffset = 4,
  alignItemWithTrigger = false,
  ...props
}: Omit<SelectPrimitive.Popup.Props, 'className' | 'style'> & {
  sideOffset?: SelectPrimitive.Positioner.Props['sideOffset'];
  alignItemWithTrigger?: SelectPrimitive.Positioner.Props['alignItemWithTrigger'];
  sx?: StyleXStyles;
}) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        alignItemWithTrigger={alignItemWithTrigger}
        sideOffset={sideOffset}
        data-slot="select-positioner"
        {...stylex.props(styles.positioner)}
      >
        <SelectPrimitive.Popup
          data-slot="select-popup"
          {...props}
          {...stylex.props(styles.popup, sx)}
        >
          <SelectPrimitive.List data-slot="select-list" {...stylex.props(styles.list)}>
            {children}
          </SelectPrimitive.List>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

function SelectItem({
  sx,
  children,
  ...props
}: Omit<SelectPrimitive.Item.Props, 'className' | 'style'> & {
  sx?: StyleXStyles;
}) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      {...props}
      {...stylex.props(styles.item, sx)}
    >
      <SelectPrimitive.ItemIndicator
        data-slot="select-item-indicator"
        {...stylex.props(styles.itemIndicator)}
      >
        <Check aria-hidden="true" {...stylex.props(styles.check)} />
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText data-slot="select-item-text" {...stylex.props(styles.itemText)}>
        {children}
      </SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}

export { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem };
