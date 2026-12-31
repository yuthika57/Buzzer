import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { Button } from './ui/button';
import ThemeToggle from './ThemeToggle';

export default function ManagementLayout() {
  const navigate = useNavigate();
  return (
    <div className="min-h-screen">
      <header className="border-b border-divider bg-canvas">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center gap-4">
          <span className="font-bold text-lg text-ink">Buzzer Host</span>
          <nav aria-label="Host navigation" className="flex flex-wrap gap-1 flex-1">
            {['Home', 'Courses', 'Games', 'Sessions'].map(label => (
              <NavLink key={label} to={`/${label.toLowerCase()}`} className={({ isActive }) =>
                `rounded-lg px-3 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-ink ${isActive ? 'bg-brand text-brand-on' : 'text-ink-muted hover:bg-surface'}`
              }>{label}</NavLink>
            ))}
          </nav>
          <ThemeToggle />
          <Button variant="ghost" size="sm" onClick={() => {
            localStorage.removeItem('token');
            navigate('/login', { replace: true });
          }}>Sign out</Button>
        </div>
      </header>
      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6"><Outlet /></main>
    </div>
  );
}
