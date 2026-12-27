import * as stylex from '@stylexjs/stylex';
import { Link } from 'react-router-dom';
import { focus, transition } from '../styles';
import { radius, surface } from '../tokens.stylex';

const styles = stylex.create({
  link: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '2.75rem',
    minHeight: '2.75rem',
    borderRadius: radius.sm,
    opacity: { default: null, ':hover': 0.8 },
    touchAction: 'manipulation',
  },
  image: { width: '8rem', maxWidth: '100%', height: 'auto' },
  onLight: { display: surface.logoOnLight },
  onDark: { display: surface.logoOnDark },
});

export default function Logo() {
  return (
    <Link
      to="/"
      aria-label="DBHub home"
      {...stylex.props(styles.link, transition.opacity, focus.ring, focus.offset)}
    >
      <img
        src="/logo-full-light.svg"
        alt=""
        width={547}
        height={132}
        {...stylex.props(styles.image, styles.onLight)}
      />
      <img
        src="/logo-full-dark.svg"
        alt=""
        width={547}
        height={132}
        {...stylex.props(styles.image, styles.onDark)}
      />
    </Link>
  );
}
