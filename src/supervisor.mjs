import { routeTask } from './router.mjs';

export function planTask(store, {
  goal,
  sensitivity = 'personal',
  sideEffects = false,
  currentSession = false,
  capabilities = {},
} = {}) {
  const task = store.createTask({ goal, sensitivity });
  store.transition(task.id, 'PLANNING', { message: 'Establishing task scope and safety boundaries.' });
  store.transition(task.id, 'ROUTING', { message: 'Selecting the lowest-cost available executor.' });
  const route = routeTask({
    sensitivity,
    capabilities: { ...capabilities, codexSession: currentSession || capabilities.codexSession },
  });
  if (!route.engine) {
    store.transition(task.id, 'BLOCKED', { message: route.reason });
    return { task: store.getTask(task.id), route };
  }
  const message = sideEffects
    ? 'Task is queued; operator must obtain per-action user approval before any external side effect.'
    : 'Task is queued for the selected operator.';
  store.transition(task.id, 'WAITING_FOR_USER', { engine: route.engine, message });
  return { task: store.getTask(task.id), route };
}

export function startTask(store, id) {
  const task = store.getTask(id);
  if (!task) throw new Error(`Task not found: ${id}`);
  if (task.status !== 'WAITING_FOR_USER') throw new Error(`Task is not queued: ${task.status}`);
  return store.transition(id, 'EXECUTING', { message: 'Operator accepted the task.' });
}
