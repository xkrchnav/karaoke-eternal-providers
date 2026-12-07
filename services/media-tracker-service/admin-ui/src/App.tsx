import { Navigate, Route, Routes } from 'react-router-dom';

import { AuthProvider, RequireAuth } from './auth';
import { Layout } from './components/Layout';
import { ApprovedPage } from './pages/ApprovedPage';
import { IssuesPage } from './pages/IssuesPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { QueuePage } from './pages/QueuePage';
import { SettingsPage } from './pages/SettingsPage';
import { SkippedPage } from './pages/SkippedPage';
import { ThemeProvider } from './theme';

export function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />

          <Route
            element={
              <RequireAuth>
                <Layout />
              </RequireAuth>
            }
          >
            <Route path="/queue" element={<QueuePage />} />
            <Route path="/approved" element={<ApprovedPage />} />
            <Route path="/skipped" element={<SkippedPage />} />
            <Route path="/issues" element={<IssuesPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>

          <Route path="/" element={<Navigate to="/queue" replace />} />
        </Routes>
      </AuthProvider>
    </ThemeProvider>
  );
}
