import { createEventStreamHost } from '@emdash/wire/live';
import { tasksWireContract } from '../api';

export const taskEvents = createEventStreamHost(tasksWireContract.events);
