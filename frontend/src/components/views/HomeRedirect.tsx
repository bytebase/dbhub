import { Navigate } from 'react-router-dom';
import * as stylex from '@stylexjs/stylex';
import { text } from '../../styles';

const styles = stylex.create({
  root: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' },
});

export default function HomeRedirect({ isLoading, firstSourceId }: { isLoading: boolean; firstSourceId?: string }) {
  if (!isLoading) {
    return <Navigate to={firstSourceId ? `/source/${firstSourceId}` : '/requests'} replace />;
  }

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(text.muted)}>Loading...</div>
    </div>
  );
}
