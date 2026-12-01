// The state of a pull request's checks (or one check) as a small icon.
import { CircleCheck, CircleDot, CircleMinus, CircleX, GitPullRequest } from 'lucide-react';

export function CiIcon({ state, size = 13 }: { state: string; size?: number }) {
  const Icon =
    state === 'pass'
      ? CircleCheck
      : state === 'fail'
        ? CircleX
        : state === 'pending'
          ? CircleDot
          : state === 'skipped'
            ? CircleMinus
            : GitPullRequest;
  return <Icon size={size} className={`ci-icon ci-${state}`} aria-hidden="true" />;
}
