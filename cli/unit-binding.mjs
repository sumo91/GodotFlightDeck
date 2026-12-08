import { createUnitExecutionBinding } from './unit-progress.mjs';
import { pathContainsSymlink, pathIsInside } from './safety.mjs';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export function resolveUnitFileOption(project, fileOption) {
  if (!fileOption) return '';
  if (typeof fileOption !== 'string' || !fileOption.trim()) {
    throw new Error('unit --file must be a non-empty .gd path');
  }
  const normalizedProject = resolve(project);
  const raw = fileOption.startsWith('res://') ? fileOption.slice('res://'.length) : fileOption;
  const target = resolve(normalizedProject, raw);
  if (!pathIsInside(normalizedProject, target)) {
    throw new Error(`unit --file must be inside the project: ${fileOption}`);
  }
  if (pathContainsSymlink(normalizedProject, target)) {
    throw new Error(`unit --file path must not contain symbolic links: ${fileOption}`);
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw new Error(`unit --file does not exist: ${fileOption}`);
  }
  if (!target.toLowerCase().endsWith('.gd')) {
    throw new Error(`unit --file must be a .gd script: ${fileOption}`);
  }
  return `res://${relative(normalizedProject, target).replaceAll('\\', '/')}`;
}

export function unitRuntimeArguments(options = {}, project = '') {
  const fileArg = options.file
    ? (project ? resolveUnitFileOption(project, options.file) : String(options.file))
    : '';
  return [
    '--tests=res://tests',
    ...(fileArg ? [`--file=${fileArg}`] : []),
    ...(options.filter ? [`--filter=${options.filter}`] : []),
  ];
}

export function verificationUnitOwnerNonce(plan, stage) {
  return createHash('sha256').update(`${plan.invocationIdentity}\0${stage.id}\0unit-owner`).digest('hex');
}

export function unitBindingForExecution({ project, report, timeoutMs, options, invocationIdentity, ownerNonce }) {
  return createUnitExecutionBinding({
    invocationIdentity,
    ownerNonce,
    project,
    outputPath: report,
    timeoutMs,
    runtimeArguments: unitRuntimeArguments(options, project),
  });
}
