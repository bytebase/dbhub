import { Component, ReactNode, ErrorInfo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ApiError } from '../api/errors';
import { text, transition } from '../styles';
import { colors, radius } from '../tokens.stylex';

const styles = stylex.create({
  screen: {
    display: 'flex',
    height: '100dvh',
    paddingInline: '1rem',
    paddingBlock: '1.5rem',
    overflow: 'auto',
    backgroundColor: colors.background,
  },
  column: { flexShrink: 0, width: '100%', maxWidth: '28rem', margin: 'auto' },
  panel: {
    padding: '1.5rem',
    borderWidth: '1px',
    borderColor: `color-mix(in oklab, ${colors.destructive} 20%, transparent)`,
    borderRadius: radius.lg,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 10%, transparent)`,
  },
  title: { marginBottom: '1rem', color: colors.foreground },
  message: { marginBottom: '1rem', color: colors.destructiveForeground },
  code: { marginBottom: '1rem' },
  reload: {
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

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Error Boundary to catch unexpected errors in the component tree
 */
export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  render() {
    if (this.state.error) {
      const error = this.state.error;
      const isApiError = error instanceof ApiError;

      return (
        <div {...stylex.props(styles.screen)}>
          <div {...stylex.props(styles.column)}>
            <div {...stylex.props(styles.panel)}>
              <h1 {...stylex.props(text.page, styles.title)}>
                Something went wrong
              </h1>
              <p {...stylex.props(text.body, text.anywhere, styles.message)}>
                {error.message}
              </p>
              {isApiError && (
                <p {...stylex.props(text.sm, text.muted, styles.code)}>
                  Error code: {error.status}
                </p>
              )}
              <button
                onClick={() => window.location.reload()}
                {...stylex.props(styles.reload, transition.colors)}
              >
                Reload page
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
