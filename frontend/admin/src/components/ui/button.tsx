import { cn } from '../../lib/utils';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'outline' | 'ghost' | 'destructive';
  size?: 'sm' | 'md' | 'lg';
}

export function Button({ className, variant = 'default', size = 'md', ...props }: ButtonProps) {
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center rounded-xl font-extrabold transition-[background-color,color,box-shadow,transform]',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2',
        'disabled:opacity-50 disabled:pointer-events-none',
        // Neo-brutalist chunky border + offset shadow that "presses" on click (T9 spec).
        variant !== 'ghost' && 'border-2 border-edge shadow-pop-sm active:translate-x-[2px] active:translate-y-[2px] active:shadow-none',
        variant === 'default' && 'bg-brand text-brand-on hover:bg-brand-strong',
        variant === 'outline' && 'bg-surface text-ink hover:bg-surface-muted',
        variant === 'ghost' && 'text-ink-muted hover:bg-surface-muted hover:text-ink',
        variant === 'destructive' && 'bg-danger text-danger-on hover:bg-danger-strong',
        size === 'sm' && 'px-3 py-1.5 text-sm',
        size === 'md' && 'px-4 py-2 text-base',
        size === 'lg' && 'px-6 py-3 text-lg',
        className
      )}
      {...props}
    />
  );
}
