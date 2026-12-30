import { lazy } from 'react';

export const SqlEditor = lazy(() => import('./SqlEditor').then(({ SqlEditor }) => ({ default: SqlEditor })));
export type { SqlEditorHandle } from './SqlEditor';
export { ParameterForm } from './ParameterForm';
export { SearchObjectsForm } from './SearchObjectsForm';
export { RunButton } from './RunButton';
export { ResultsTable } from './ResultsTable';
export { ResultsTabs } from './ResultsTabs';
export type { ResultTab } from './types';
