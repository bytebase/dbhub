import { BrowserRouter, Navigate, Routes, Route } from 'react-router-dom';
import { sourcePath } from './lib/routes';
import Layout from './components/Layout';
import RequestView from './components/views/RequestView';
import SourceDetailView from './components/views/SourceDetailView';
import ToolDetailView from './components/views/ToolDetailView';
import NotFoundView from './components/views/NotFoundView';
import ErrorBoundary from './components/ErrorBoundary';
import { fetchSources } from './api/sources';
import { usePageData } from './hooks/use-page-data';
import { PageLoading, PageLoadError } from './components/WorkbenchState';

export default function App() {
  const { data: sources, isLoading, error, retry } = usePageData(fetchSources);
  const firstSourceId = sources?.[0]?.id;

  return (
    <ErrorBoundary>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Layout sources={sources ?? []} isLoading={isLoading} retrySources={error ? retry : undefined} />}>
            <Route index element={
              isLoading ? <PageLoading label="Loading data sources…" /> :
              error ? <PageLoadError title="Could not load data sources" message={error.message} onRetry={retry} /> :
              <Navigate to={firstSourceId ? sourcePath(firstSourceId) : '/requests'} replace />
            } />
            <Route path="requests" element={<RequestView />} />
            <Route path="source/:sourceId" element={<SourceDetailView />} />
            <Route path="source/:sourceId/tool/:toolName" element={<ToolDetailView />} />
            <Route path="*" element={<NotFoundView />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
