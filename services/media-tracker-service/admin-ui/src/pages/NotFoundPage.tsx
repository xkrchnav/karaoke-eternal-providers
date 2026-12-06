import { Link } from 'react-router-dom';

import { EmptyState } from '../components/State';

export function NotFoundPage() {
  return (
    <EmptyState
      title="Page not found"
      description="The link may be out of date, or the page never existed."
    >
      <Link to="/queue" className="btn btn-primary">
        Back to the queue
      </Link>
    </EmptyState>
  );
}
