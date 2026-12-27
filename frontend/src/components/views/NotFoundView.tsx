import * as stylex from '@stylexjs/stylex';
import { Link } from 'react-router-dom';
import { layout, text, transition } from '../../styles';
import { colors, radius } from '../../tokens.stylex';

const styles = stylex.create({
  sections: { gap: '1.5rem' },
  title: { marginBottom: '1rem', color: colors.foreground },
  panel: { padding: '1.5rem', borderRadius: radius.lg, backgroundColor: colors.muted },
  lead: { marginBottom: '1rem' },
  reasons: { listStyleType: 'disc', listStylePosition: 'inside' },
  reason: { marginBottom: { default: '0.5rem', ':last-child': 0 } },
  home: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingInline: '1rem',
    paddingBlock: '0.5rem',
    borderRadius: radius.md,
    backgroundColor: {
      default: colors.primary,
      ':hover': `color-mix(in oklab, ${colors.primary} 90%, transparent)`,
    },
    color: colors.primaryForeground,
  },
});

export default function NotFoundView() {
  return (
    <div {...stylex.props(layout.page, layout.narrow)}>
      <div {...stylex.props(layout.stack, styles.sections)}>
        <div>
          <h1 {...stylex.props(text.page, styles.title)}>
            404 - Page Not Found
          </h1>
          <p {...stylex.props(text.body, text.muted, text.prose, text.pretty)}>
            The page you're looking for doesn't exist.
          </p>
        </div>

        <div {...stylex.props(styles.panel)}>
          <p {...stylex.props(text.muted, styles.lead)}>
            The URL you entered could not be found. This might be because:
          </p>
          <ul {...stylex.props(text.muted, styles.reasons)}>
            <li {...stylex.props(styles.reason)}>The page was moved or deleted</li>
            <li {...stylex.props(styles.reason)}>You typed the URL incorrectly</li>
            <li {...stylex.props(styles.reason)}>The resource ID is invalid</li>
          </ul>
        </div>

        <div>
          <Link to="/" {...stylex.props(styles.home, transition.colors)}>
            Go to Data Sources
          </Link>
        </div>
      </div>
    </div>
  );
}
