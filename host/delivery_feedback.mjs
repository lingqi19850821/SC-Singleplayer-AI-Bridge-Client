// The worker validates the original public wait shape. A disabled condition
// must never turn an invalid request into a valid wait by deleting bad input.
const thresholds = ['minerals_at_least', 'gas_at_least', 'supply_available_at_least'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function projectWaitAction(action, delivery) {
  if (!delivery || delivery.allEnabled || action?.op !== 'wait_until' || !record(action.args)) return action;
  const args = {...action.args};
  if (!delivery.allows('resources')) {
    for (const key of thresholds) {
      // Larger numbers serialize in exponent notation, which Python reads
      // as a float and rejects even for a mathematically integral value.
      if (Number.isInteger(args[key]) && args[key] >= 0 && args[key] < 1e21) delete args[key];
    }
  }
  if (args.wake_on_threat === true && !delivery.allows('threats')) args.wake_on_threat = false;
  const kinds = args.event_kinds;
  // Match PlayerSession._validate_wait_until's limit before narrowing the
  // subscription. Keep the historical spelling in the public request.
  if (Array.isArray(kinds) && kinds.length <= 16) {
    // Python str.strip includes the Unicode whitespace set and U+001C..1F.
    args.event_kinds = kinds.filter(kind =>
      typeof kind !== 'string' || /^[\p{White_Space}\u001c-\u001f]*$/u.test(kind) || delivery.allowsEvent(kind));
  }
  return {...action, args};
}

// Worker result fields describe the action, including tickets it returned,
// partial execution, and failure diagnostics. Background samples travel in
// feedback, except for the following wait outputs and urgent event hints.
const samples = new Map([
  ['resources', 'resources'], ['resource_sites', 'resources'],
  ['state', 'status'], ['own_units', 'own'], ['units', 'view'], ['view_refresh', 'view'],
  ['command_card', 'selection'], ['placement_preview', 'selection'], ['placement_grid', 'selection'],
]);
const feedbackFields = new Map([...samples,
  ['mode', 'selection'], ['target', 'selection'], ['selection', 'selection'],
]);
const metadata = new Set(['schema', 'non_atomic', 'revision', 'status', 'reason']);

function projectFields(value, delivery, feedback = false) {
  if (!record(value)) return value;
  const projected = {...value};
  for (const [key, row] of Object.entries(value)) {
    if (key === 'events' || key === 'urgent_events') {
      // Urgent hints may include a separate legacy camera notification
      // paired with an offscreen hit. Never send its coordinates alone.
      if (key === 'urgent_events' && !delivery.allows('threats')) {
        delete projected[key];
      } else if (Array.isArray(row)) {
        projected[key] = row.filter(event => typeof event?.kind === 'string'
          ? delivery.allowsEvent(event.kind, event) : delivery.allows('other'));
      } else if (!delivery.allows('other')) delete projected[key];
    } else if (key === 'feedback' || key === 'result') {
      projected[key] = projectFields(row, delivery, key === 'feedback');
    } else if (key === 'steps' && Array.isArray(row)) {
      projected.steps = row.map(step => projectFields(step, delivery));
    } else {
      const category = (feedback ? feedbackFields : samples).get(key);
      if (category) {
        // A reopened category may still have a pre-switch cache entry even
        // when every category is now enabled. Check the sample's freshness.
        if (!delivery.allows(category) || delivery.allowsFeedback?.(category, row) === false) {
          delete projected[key];
        }
      } else if (feedback && !metadata.has(key) && !delivery.allowsSource(key)) {
        delete projected[key];
      }
    }
  }
  // A subscription can be changed while a wait is already returning.
  const trigger = value.triggered_by;
  if ((thresholds.includes(trigger) && !delivery.allows('resources')) ||
      (trigger === 'threat_event' && !delivery.allows('threats')) ||
      (trigger === 'event_kind' && !projected.events?.length)) delete projected.triggered_by;
  if (value.view_refresh?.event_tick_ms != null && !delivery.allows('threats')) delete projected.view_refresh;
  return projected;
}

export function projectActionFeedback(response, delivery) {
  if (!delivery || (delivery.allEnabled && !delivery.allowsFeedback)) return response;
  return projectFields(response, delivery);
}
