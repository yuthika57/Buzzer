import { cn } from '../../lib/utils';

type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

export function Input({ className, ...props }: InputProps) {
  return (
    <input
      className={cn(
        'w-full rounded-xl border-2 border-edge bg-surface px-4 py-3',
        'text-ink placeholder:text-ink-muted text-base',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2',
        className
      )}
      {...props}
    />
  );
}
