import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';

import type {
  FileTreeLogger,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const pathExistenceText = z.string().min(1).max(8192).refine((value) => !value.includes('\0'));

/** Chat Markdown references arrive as one batch; ids correlate the per-path verdicts. */
const pathExistenceBatchSchema = z.object({
  items: z.array(z.object({
    id: pathExistenceText,
    path: pathExistenceText,
    projectId: pathExistenceText.optional(),
  }).strict()).min(1).max(50),
}).strict()
  .refine(({ items }) => new Set(items.map(({ id }) => id)).size === items.length);

/**
 * Directories the browser expands, refreshes or reveals arrive as one batch.
 * An empty string is the project root, so paths here may be empty. `showHidden`
 * lifts the ignore filtering for this batch (the service keeps VCS metadata
 * directories hidden).
 */
const directoryBatchSchema = z.object({
  paths: z.array(z.string().max(8192).refine((value) => !value.includes('\0'))).min(1).max(50),
  showHidden: z.boolean().optional(),
}).strict();

const DEFAULT_SEARCH_LIMIT = 50;

/** Search parameters come from the query string, so every value is optional text. */
const fileSearchQuerySchema = z.object({
  q: z.string().max(1024).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(200)).optional(),
  type: z.enum(['file', 'any']).optional(),
});

type FileTreeUploadLimits = {
  maximumFileSizeMegabytes: number;
  maximumFileCount: number;
};

type UploadedRequest = Request & {
  files?: Express.Multer.File[];
};

function readBody(request: Request): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null
    ? request.body as Record<string, unknown>
    : {};
}

function readRequiredString(value: unknown, fieldName: string, message?: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(message ?? `${fieldName} is required`, {
      code: 'INVALID_FILE_TREE_REQUEST',
      statusCode: 400,
    });
  }
  return value;
}

function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readProjectId(request: Request): string {
  return readRequiredString(request.params.projectId, 'projectId');
}

function readEntryType(value: unknown): 'file' | 'directory' {
  if (value !== 'file' && value !== 'directory') {
    throw new AppError('Type must be "file" or "directory"', {
      code: 'INVALID_FILE_TREE_ENTRY_TYPE',
      statusCode: 400,
    });
  }
  return value;
}

function readRelativePaths(value: unknown): string[] {
  if (typeof value !== 'string' || !value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function readRequestedFileCount(value: unknown, fallbackCount: number): number {
  const parsedCount = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : fallbackCount;
}

function normalizeUploadedFiles(request: UploadedRequest): FileTreeUploadedFile[] {
  return Array.isArray(request.files)
    ? request.files.map((file) => ({
        originalName: file.originalname,
        temporaryPath: file.path,
        size: file.size,
        mimeType: file.mimetype,
      }))
    : [];
}

function createRouteHandler(
  operation: (request: Request, response: Response) => void | Promise<void>,
  logger: FileTreeLogger,
): RequestHandler {
  return async (request, response) => {
    try {
      await operation(request, response);
    } catch (error) {
      if (error instanceof AppError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      logger.error('File Tree API error', error);
      response.status(500).json({ error: message });
    }
  };
}

/**
 * Builds the File Tree HTTP router for the server composition root and route tests.
 * Paths are relative to the module's `/api/file-tree` mount point so the
 * complete HTTP surface has one feature-owned namespace.
 */
export function createFileTreeRouter(
  services: FileTreeServices,
  uploadFilesMiddleware: RequestHandler,
  uploadLimits: FileTreeUploadLimits,
  logger: FileTreeLogger,
): express.Router {
  const router = express.Router();

  router.get('/browse-filesystem', createRouteHandler(async (request, response) => {
    response.json(await services.browseWorkspace(readOptionalString(request.query.path)));
  }, logger));

  router.post('/create-folder', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const folderPath = readRequiredString(body.path, 'path', 'Path is required');
    response.json(await services.createWorkspaceFolder(folderPath));
  }, logger));

  router.get('/projects/:projectId/file', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.filePath, 'filePath', 'Invalid file path');
    response.json(await services.readTextFile(readProjectId(request), filePath));
  }, logger));

  // Size-only probe for the large-file open confirmation; the service applies
  // the same readable-path rules as `readTextFile` and never reads contents.
  router.get('/projects/:projectId/stat', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.filePath, 'filePath', 'Invalid file path');
    response.json(await services.statFile(readProjectId(request), filePath));
  }, logger));

  // Read-only access to allowlisted external files (Antigravity brain plan
  // documents or linked project worktrees); the service enforces the allowlist,
  // routes stay thin.
  router.get('/external-file', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.path, 'path', 'Invalid file path');
    const projectId = readOptionalString(request.query.projectId);
    response.json(await services.readExternalTextFile(filePath, projectId ?? undefined));
  }, logger));

  // Streaming read-only access to allowlisted external files (media/attachments/artifacts
  // or linked project worktrees); the service enforces the allowlist, routes stay thin.
  router.get('/external-file/content', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.path, 'path', 'Invalid file path');
    const projectId = readOptionalString(request.query.projectId);
    const file = await services.openExternalFile(filePath, projectId ?? undefined);
    response.setHeader('Content-Type', file.contentType);
    file.stream.pipe(response);
    file.stream.on('error', (error) => {
      logger.error('Error streaming external file content', error);
      if (!response.headersSent) {
        response.status(500).json({ error: 'Error reading file' });
      }
    });
  }, logger));

  // Batched readability probe for chat Markdown path references; the service
  // applies the same allowlist and project boundaries as reads and returns one
  // HTTP-style status per id, so routes stay thin.
  router.post('/paths/exists', createRouteHandler(async (request, response) => {
    const parsed = pathExistenceBatchSchema.safeParse(readBody(request));
    if (!parsed.success) {
      throw new AppError('Invalid path batch', { code: 'INVALID_FILE_TREE_REQUEST', statusCode: 400 });
    }
    response.json({ results: await services.checkPathsExist(parsed.data.items) });
  }, logger));

  router.get('/projects/:projectId/files/content', createRouteHandler(async (request, response) => {
    const filePath = readRequiredString(request.query.path, 'path', 'Invalid file path');
    const file = await services.openFile(readProjectId(request), filePath);
    response.setHeader('Content-Type', file.contentType);
    file.stream.pipe(response);
    file.stream.on('error', (error) => {
      logger.error('Error streaming File Tree content', error);
      if (!response.headersSent) {
        response.status(500).json({ error: 'Error reading file' });
      }
    });
  }, logger));

  router.put('/projects/:projectId/file', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const filePath = readRequiredString(body.filePath, 'filePath', 'Invalid file path');
    if (body.content === undefined) {
      throw new AppError('Content is required', {
        code: 'FILE_CONTENT_REQUIRED',
        statusCode: 400,
      });
    }
    if (typeof body.content !== 'string') {
      throw new AppError('Content must be a string', {
        code: 'INVALID_FILE_CONTENT',
        statusCode: 400,
      });
    }
    response.json(await services.saveTextFile(readProjectId(request), filePath, body.content));
  }, logger));

  router.post('/projects/:projectId/directories', createRouteHandler(async (request, response) => {
    const parsed = directoryBatchSchema.safeParse(readBody(request));
    if (!parsed.success) {
      throw new AppError('Invalid directory batch', { code: 'INVALID_FILE_TREE_REQUEST', statusCode: 400 });
    }
    response.json({
      directories: await services.listDirectories(readProjectId(request), parsed.data.paths, {
        showHidden: parsed.data.showHidden,
      }),
    });
  }, logger));

  router.get('/projects/:projectId/files/search', createRouteHandler(async (request, response) => {
    const parsed = fileSearchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('Invalid file search', { code: 'INVALID_FILE_TREE_REQUEST', statusCode: 400 });
    }
    response.json(await services.searchFiles({
      projectId: readProjectId(request),
      query: parsed.data.q ?? '',
      limit: parsed.data.limit ?? DEFAULT_SEARCH_LIMIT,
      type: parsed.data.type ?? 'file',
    }));
  }, logger));

  router.post('/projects/:projectId/files/create', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    if (!body.name || !body.type) {
      throw new AppError('Name and type are required', {
        code: 'FILE_TREE_ENTRY_FIELDS_REQUIRED',
        statusCode: 400,
      });
    }
    const name = readRequiredString(body.name, 'name');
    const type = readEntryType(body.type);
    const parentPath = readOptionalString(body.path) ?? '';
    response.json(await services.createEntry({
      projectId: readProjectId(request),
      parentPath,
      type,
      name,
    }));
  }, logger));

  router.put('/projects/:projectId/files/rename', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    if (!body.oldPath || !body.newName) {
      throw new AppError('oldPath and newName are required', {
        code: 'FILE_TREE_RENAME_FIELDS_REQUIRED',
        statusCode: 400,
      });
    }
    response.json(await services.renameEntry({
      projectId: readProjectId(request),
      oldPath: readRequiredString(body.oldPath, 'oldPath'),
      newName: readRequiredString(body.newName, 'newName'),
    }));
  }, logger));

  router.delete('/projects/:projectId/files', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    const targetPath = readRequiredString(body.path, 'path', 'Path is required');
    response.json(await services.deleteEntry({
      projectId: readProjectId(request),
      targetPath,
    }));
  }, logger));

  // The size cap comes from the server's environment, so the prebuilt client
  // asks for it here instead of baking a number into its bundle.
  router.get('/upload-limits', (_request, response) => {
    response.json({
      maximumFileSizeMegabytes: uploadLimits.maximumFileSizeMegabytes,
      maximumFileCount: uploadLimits.maximumFileCount,
    });
  });

  const uploadHandler = createRouteHandler(async (request, response) => {
    const uploadedRequest = request as UploadedRequest;
    const body = readBody(request);
    const files = normalizeUploadedFiles(uploadedRequest);
    response.json(await services.storeUploadedFiles({
      projectId: readProjectId(request),
      targetPath: readOptionalString(body.targetPath) ?? '',
      relativePaths: readRelativePaths(body.relativePaths),
      requestedFileCount: readRequestedFileCount(body.requestedFileCount, files.length),
      files,
    }));
  }, logger);

  router.post(
    '/projects/:projectId/files/upload',
    (request: Request, response: Response, next: NextFunction) => {
      uploadFilesMiddleware(request, response, (error?: unknown) => {
        if (!error) {
          void uploadHandler(request, response, next);
          return;
        }

        const errorCode = typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : null;
        if (errorCode === 'LIMIT_FILE_SIZE') {
          response.status(400).json({
            error: `File too large. Maximum size is ${uploadLimits.maximumFileSizeMegabytes}MB.`,
          });
          return;
        }
        if (errorCode === 'LIMIT_FILE_COUNT') {
          response.status(400).json({
            error: `Too many files. Maximum is ${uploadLimits.maximumFileCount} files.`,
          });
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        response.status(500).json({ error: message });
      });
    },
  );

  return router;
}
