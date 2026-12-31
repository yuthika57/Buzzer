import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import type { Course } from '../types/management';
import { Card } from '../components/ui/card';

export default function CoursesPage() {
  const [courses, setCourses] = useState<Course[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api.get<Course[]>('/game/my-courses').then(data => {
      if (current) setCourses(data);
    }).catch(err => {
      if (current) setError(err instanceof Error ? err.message : 'Failed to load courses');
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, []);
  return <div className="space-y-5">
    <h1 className="text-2xl font-bold">Courses</h1>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {loading ? <p role="status" className="text-ink-muted">Loading courses…</p> : courses.length === 0 ?
      <p className="text-ink-muted">No courses available. Ask an administrator for HOST access to your course.</p> :
      courses.map(course => <Card key={course.id} className="p-5 flex flex-wrap items-center justify-between gap-4">
        <div><h2 className="font-semibold">{course.name}</h2><p className="text-ink-muted text-sm">{course.semester}</p></div>
        <Link className="text-ink underline hover:text-ink" to={`/courses/${course.id}/roster`}>Manage roster<span className="sr-only"> for {course.name}</span></Link>
      </Card>)}
  </div>;
}
