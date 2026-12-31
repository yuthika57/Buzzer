import { BrowserRouter, Navigate, Outlet, Route, Routes, useNavigate, NavLink } from 'react-router-dom';
import { BookOpen, Users, Gamepad2, ListOrdered, UserX, LogOut, ExternalLink } from 'lucide-react';
import LoginPage from './pages/LoginPage';
import CoursesPage from './pages/CoursesPage';
import UsersPage from './pages/UsersPage';
import UserDetailPage from './pages/UserDetailPage';
import GuestsPage from './pages/GuestsPage';
import GameMaintenancePage from './pages/GameMaintenancePage';
import QuestionsPage from './pages/QuestionsPage';
import { appUrl } from './lib/appLinks';
import ThemeToggle from './components/ThemeToggle';

function RequireAdmin() {
  const token = localStorage.getItem('token');
  if (!token) return <Navigate to="/login" replace />;
  return <Outlet />;
}

function AdminLayout() {
  const navigate = useNavigate();

  function logout() {
    localStorage.removeItem('token');
    navigate('/login');
  }

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-3 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors ${
      isActive
        ? 'bg-brand text-brand-on'
        : 'text-ink-muted hover:bg-surface-muted hover:text-ink'
    }`;

  return (
    <div className="flex min-h-screen">
      {/* Sidebar */}
      <aside className="w-56 shrink-0 bg-canvas border-r border-divider flex flex-col">
        <div className="px-6 py-5 border-b border-divider">
          <h1 className="text-lg font-bold text-ink">Buzzer Admin</h1>
        </div>
        <nav aria-label="Administration" className="flex-1 p-3 space-y-1">
          <NavLink to="/users" className={linkClass}>
            <Users size={16} /> Users
          </NavLink>
          <NavLink to="/courses" className={linkClass}>
            <BookOpen size={16} /> Courses
          </NavLink>
          <NavLink to="/guests" className={linkClass}>
            <UserX size={16} /> Guests
          </NavLink>
          <NavLink to="/games" className={linkClass}>
            <Gamepad2 size={16} className="shrink-0" /> Games (maintenance)
          </NavLink>
          <NavLink to="/questions" className={linkClass}>
            <ListOrdered size={16} className="shrink-0" /> Questions
          </NavLink>
        </nav>
        <nav aria-label="Other apps" className="p-3 border-t border-divider space-y-1">
          <a href={appUrl('host')} className="flex items-center gap-3 px-4 py-2 text-sm text-ink-muted rounded-lg hover:bg-surface hover:text-ink focus-visible:outline focus-visible:outline-ink">
            <ExternalLink size={14} /> Host tools
          </a>
          <a href={appUrl('player', '/join')} className="flex items-center gap-3 px-4 py-2 text-sm text-ink-muted rounded-lg hover:bg-surface hover:text-ink focus-visible:outline focus-visible:outline-ink">
            <ExternalLink size={14} /> Player app
          </a>
        </nav>
        <div className="px-4 py-3 border-t border-divider flex items-center justify-between gap-3">
          <span className="text-sm text-ink-muted">Theme</span>
          <ThemeToggle />
        </div>
        <div className="p-3 border-t border-divider">
          <button
            onClick={logout}
            className="flex items-center gap-3 px-4 py-2.5 rounded-lg text-sm font-medium text-ink-muted hover:bg-surface-muted hover:text-ink w-full transition-colors"
          >
            <LogOut size={16} /> Logout
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="min-w-0 flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<RequireAdmin />}>
          <Route element={<AdminLayout />}>
            <Route path="/courses" element={<CoursesPage />} />
            <Route path="/users" element={<UsersPage />} />
            <Route path="/users/:userId" element={<UserDetailPage />} />
            <Route path="/guests" element={<GuestsPage />} />
            <Route path="/games" element={<GameMaintenancePage />} />
            <Route path="/questions" element={<QuestionsPage />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/users" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
