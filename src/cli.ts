#!/usr/bin/env bun
/**
 * UBC doesn't let students create Canvas API tokens, so this signs in with CWL in a real browser and calls the Canvas
 * API with that browser session's cookie.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAuth } from './auth';
import { createCanvas } from './canvas';
import { canvasGet } from './canvas-get';
import { canvasReadFile } from './canvas-read-file';
import { serve } from './mcp';

const env = process.env;
const base = new URL(env.CANVAS_URL || 'https://canvas.ubc.ca');
const dir = env.UBC_CANVAS_MCP_DIR || join(homedir(), '.ubc-canvas-mcp');

const auth = createAuth(base, dir);
const canvas = createCanvas(base, auth.cookie);

try {
  switch (process.argv[2] ?? 'serve') {
    case 'serve':
      await serve([canvasGet(canvas), canvasReadFile(canvas)]);
      break;
    case 'login': {
      await auth.login(process.argv.includes('--remember'));
      const me = await canvas.get<{ name: string }>('users/self');
      console.log(`Signed in as ${me.name}.`);
      break;
    }
    case 'logout':
      await auth.logout();
      console.log('Signed out: removed the browser profile, session and any saved CWL login.');
      break;
    default:
      console.error('usage: ubc-canvas-mcp [serve | login [--remember] | logout]');
      process.exit(1);
  }
} catch (e) {
  // A command-line failure is for a person: the message, not a stack trace.
  console.error((e as Error).message);
  process.exit(1);
}
