import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import * as stylex from '@stylexjs/stylex';
import { fetchSources } from '../../api/sources';
import { text } from '../../styles';

const styles = stylex.create({
  root: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' },
});

export default function HomeRedirect() {
  const navigate = useNavigate();

  useEffect(() => {
    fetchSources().then((sources) => {
      if (sources.length > 0) {
        navigate(`/source/${sources[0].id}`, { replace: true });
      } else {
        navigate('/requests', { replace: true });
      }
    }).catch(() => {
      navigate('/requests', { replace: true });
    });
  }, []);

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(text.muted)}>Loading...</div>
    </div>
  );
}
