import { useContext, useCallback, useEffect, useRef, useState } from 'react';
import type { FocusEvent } from 'react';
import { useTranslation } from 'react-i18next';
import JSZip from 'jszip';

import { DownloadContext } from '@/modules/downloads';
import { api } from '@/shared/api';
import type { FileTreeNode,Project } from '@/shared/types';
import { copyTextToClipboard, saveOrShareBlob } from '@/shared/utils';

// Invalid filename characters
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/;
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// Stage of an open create/rename input with the server.
type NameInputStage = 'closed' | 'editing' | 'sending' | 'refused';

type NameInputChannelState = {
  stage: NameInputStage;
  value: string;
  token: number;
  blurTimer: ReturnType<typeof setTimeout> | null;
};

type NameInputChannel = {
  open: (initialValue: string) => void;
  close: () => void;
  updateValue: (value: string) => void;
  scheduleBlurConfirm: (input: HTMLInputElement, confirm: () => void) => void;
  markRefused: () => void;
  beginSend: () => number | null;
  finishSendFailure: (token: number, submittedValue: string) => void;
  isCurrent: (token: number) => boolean;
  canConfirm: () => boolean;
  dispose: () => void;
};

type NameSubmitArgs = {
  channel: NameInputChannel;
  value: string;
  request: () => Promise<Response>;
  successMessage: string;
  fallbackError: string;
  onClose: () => void;
};

const NAME_INPUT_BLUR_DELAY_MS = 100;

// Manages a single inline name-input lifecycle (rename or create) with a
// per-session token and cancelable blur timer so switching targets, project
// changes, or unmount never let a stale blur timer submit or cancel another edit.
function createNameInputChannel(): NameInputChannel {
  const state: NameInputChannelState = {
    stage: 'closed',
    value: '',
    token: 0,
    blurTimer: null,
  };

  const clearBlurTimer = () => {
    if (state.blurTimer !== null) {
      clearTimeout(state.blurTimer);
      state.blurTimer = null;
    }
  };

  return {
    open(initialValue: string) {
      clearBlurTimer();
      state.token += 1;
      state.stage = 'editing';
      state.value = initialValue;
    },
    close() {
      clearBlurTimer();
      state.token += 1;
      state.stage = 'closed';
      state.value = '';
    },
    updateValue(value: string) {
      if (state.stage === 'refused') {
        state.stage = 'editing';
      }
      state.value = value;
    },
    // Losing focus confirms only an unsent edit session triggered by the user
    // moving focus away (never a disabled-input blur or a superseded session).
    scheduleBlurConfirm(input: HTMLInputElement, confirm: () => void) {
      if (input.disabled || state.stage !== 'editing') return;
      clearBlurTimer();
      const scheduledToken = state.token;
      state.blurTimer = setTimeout(() => {
        state.blurTimer = null;
        if (state.token === scheduledToken && state.stage === 'editing') {
          confirm();
        }
      }, NAME_INPUT_BLUR_DELAY_MS);
    },
    markRefused() {
      clearBlurTimer();
      if (state.stage === 'editing') {
        state.stage = 'refused';
      }
    },
    beginSend() {
      if (state.stage === 'sending' || state.stage === 'closed') return null;
      clearBlurTimer();
      state.stage = 'sending';
      return state.token;
    },
    finishSendFailure(token: number, submittedValue: string) {
      if (state.token === token && state.stage === 'sending') {
        state.stage = state.value === submittedValue ? 'refused' : 'editing';
      }
    },
    isCurrent(token: number) {
      return state.token === token;
    },
    canConfirm() {
      return state.stage !== 'sending' && state.stage !== 'closed';
    },
    dispose() {
      clearBlurTimer();
      state.token += 1;
      state.stage = 'closed';
    },
  };
}

export type ToastMessage = {
  message: string;
  type: 'success' | 'error';
};

export type DeleteConfirmation = {
  isOpen: boolean;
  item: FileTreeNode | null;
};

export type UseFileTreeOperationsOptions = {
  selectedProject: Project | null;
  onRefresh: () => void;
  showToast: (message: string, type: 'success' | 'error') => void;
};

export type UseFileTreeOperationsResult = {
  // Rename operations
  renamingItem: FileTreeNode | null;
  renameValue: string;
  handleStartRename: (item: FileTreeNode) => void;
  handleCancelRename: () => void;
  handleConfirmRename: () => Promise<void>;
  handleRenameInputBlur: (event: FocusEvent<HTMLInputElement>) => void;
  setRenameValue: (value: string) => void;

  // Delete operations
  deleteConfirmation: DeleteConfirmation;
  handleStartDelete: (item: FileTreeNode) => void;
  handleCancelDelete: () => void;
  handleConfirmDelete: () => Promise<void>;

  // Create operations
  isCreating: boolean;
  newItemParent: string;
  newItemType: 'file' | 'directory';
  newItemName: string;
  handleStartCreate: (parentPath: string, type: 'file' | 'directory') => void;
  handleCancelCreate: () => void;
  handleConfirmCreate: () => Promise<void>;
  handleCreateInputBlur: (event: FocusEvent<HTMLInputElement>) => void;
  setNewItemName: (name: string) => void;

  // Other operations
  handleCopyPath: (item: FileTreeNode) => void;
  handleDownload: (item: FileTreeNode) => Promise<void>;

  // Loading state
  operationLoading: boolean;

  // Validation
};

export function useFileTreeOperations({
  selectedProject,
  onRefresh,
  showToast,
}: UseFileTreeOperationsOptions): UseFileTreeOperationsResult {
  const download = useContext(DownloadContext);
  const { t } = useTranslation();

  // State
  const [renamingItem, setRenamingItem] = useState<FileTreeNode | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteConfirmation>({
    isOpen: false,
    item: null,
  });
  const [isCreating, setIsCreating] = useState(false);
  const [newItemParent, setNewItemParent] = useState('');
  const [newItemType, setNewItemType] = useState<'file' | 'directory'>('file');
  const [newItemName, setNewItemName] = useState('');
  const [operationLoading, setOperationLoading] = useState(false);
  // Track create/rename lifecycles independently so switching between channels
  // never cancels a just-blurred confirmation, while same-channel switches,
  // project changes, and unmount cancel stale blur timers via session tokens.
  const renameChannelRef = useRef<NameInputChannel>(createNameInputChannel());
  const createChannelRef = useRef<NameInputChannel>(createNameInputChannel());

  const projectId = selectedProject?.projectId ?? null;
  const prevProjectIdRef = useRef<string | null>(projectId);

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    renameChannelRef.current.close();
    createChannelRef.current.close();
    setRenamingItem(null);
    setRenameValue('');
    setIsCreating(false);
    setNewItemParent('');
    setNewItemName('');
  }, [projectId]);

  useEffect(() => {
    const renameChannel = renameChannelRef.current;
    const createChannel = createChannelRef.current;
    return () => {
      renameChannel.dispose();
      createChannel.dispose();
    };
  }, []);

  // Validation
  const validateFilename = useCallback((name: string): string | null => {
    if (!name || !name.trim()) {
      return t('fileTree.validation.emptyName', 'Filename cannot be empty');
    }
    if (INVALID_FILENAME_CHARS.test(name)) {
      return t('fileTree.validation.invalidChars', 'Filename contains invalid characters');
    }
    if (RESERVED_NAMES.test(name)) {
      return t('fileTree.validation.reserved', 'Filename is a reserved name');
    }
    if (/^\.+$/.test(name)) {
      return t('fileTree.validation.dotsOnly', 'Filename cannot be only dots');
    }
    return null;
  }, [t]);

  const runNameSubmit = useCallback(async ({
    channel,
    value,
    request,
    successMessage,
    fallbackError,
    onClose,
  }: NameSubmitArgs) => {
    if (!channel.canConfirm()) return;

    const error = validateFilename(value);
    if (error) {
      channel.markRefused();
      showToast(error, 'error');
      return;
    }

    const sessionToken = channel.beginSend();
    if (sessionToken === null) return;

    setOperationLoading(true);
    try {
      const response = await request();

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || fallbackError);
      }

      showToast(successMessage, 'success');
      onRefresh();
      if (channel.isCurrent(sessionToken)) {
        onClose();
      }
    } catch (err) {
      channel.finishSendFailure(sessionToken, value);
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [validateFilename, showToast, onRefresh]);

  // Rename operations
  const handleStartRename = useCallback((item: FileTreeNode) => {
    // Leave createChannel untouched so a pending blurred create still commits.
    renameChannelRef.current.open(item.name);
    setRenamingItem(item);
    setRenameValue(item.name);
    setIsCreating(false);
  }, []);

  const handleCancelRename = useCallback(() => {
    renameChannelRef.current.close();
    setRenamingItem(null);
    setRenameValue('');
  }, []);

  const changeRenameValue = useCallback((value: string) => {
    renameChannelRef.current.updateValue(value);
    setRenameValue(value);
  }, []);

  const handleConfirmRename = useCallback(async () => {
    if (!renamingItem || !selectedProject) return;
    if (!renameChannelRef.current.canConfirm()) return;

    if (renameValue === renamingItem.name) {
      handleCancelRename();
      return;
    }

    await runNameSubmit({
      channel: renameChannelRef.current,
      value: renameValue,
      request: () => api.renameFile(selectedProject.projectId, {
        oldPath: renamingItem.path,
        newName: renameValue,
      }),
      successMessage: t('fileTree.toast.renamed', 'Renamed successfully'),
      fallbackError: 'Failed to rename',
      onClose: handleCancelRename,
    });
  }, [renamingItem, renameValue, selectedProject, handleCancelRename, runNameSubmit, t]);

  const handleRenameInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    renameChannelRef.current.scheduleBlurConfirm(event.currentTarget, handleConfirmRename);
  }, [handleConfirmRename]);

  // Delete operations
  const handleStartDelete = useCallback((item: FileTreeNode) => {
    setDeleteConfirmation({ isOpen: true, item });
  }, []);

  const handleCancelDelete = useCallback(() => {
    setDeleteConfirmation({ isOpen: false, item: null });
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    const { item } = deleteConfirmation;
    if (!item || !selectedProject) return;

    setOperationLoading(true);
    try {
      const response = await api.deleteFile(selectedProject.projectId, {
        path: item.path,
        type: item.type,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to delete');
      }

      showToast(
        item.type === 'directory'
          ? t('fileTree.toast.folderDeleted', 'Folder deleted')
          : t('fileTree.toast.fileDeleted', 'File deleted'),
        'success'
      );
      onRefresh();
      handleCancelDelete();
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [deleteConfirmation, selectedProject, showToast, t, onRefresh, handleCancelDelete]);

  // Create operations
  const handleStartCreate = useCallback((parentPath: string, type: 'file' | 'directory') => {
    const defaultName = type === 'file' ? 'untitled.txt' : 'new-folder';
    // Leave renameChannel untouched so a pending blurred rename still commits.
    createChannelRef.current.open(defaultName);
    setNewItemParent(parentPath || '');
    setNewItemType(type);
    setNewItemName(defaultName);
    setIsCreating(true);
    setRenamingItem(null);
  }, []);

  const handleCancelCreate = useCallback(() => {
    createChannelRef.current.close();
    setIsCreating(false);
    setNewItemParent('');
    setNewItemName('');
  }, []);

  const changeNewItemName = useCallback((name: string) => {
    createChannelRef.current.updateValue(name);
    setNewItemName(name);
  }, []);

  const handleConfirmCreate = useCallback(async () => {
    if (!selectedProject) return;

    await runNameSubmit({
      channel: createChannelRef.current,
      value: newItemName,
      request: () => api.createFile(selectedProject.projectId, {
        path: newItemParent,
        type: newItemType,
        name: newItemName,
      }),
      successMessage: newItemType === 'file'
        ? t('fileTree.toast.fileCreated', 'File created successfully')
        : t('fileTree.toast.folderCreated', 'Folder created successfully'),
      fallbackError: 'Failed to create',
      onClose: handleCancelCreate,
    });
  }, [selectedProject, newItemParent, newItemType, newItemName, handleCancelCreate, runNameSubmit, t]);

  const handleCreateInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    createChannelRef.current.scheduleBlurConfirm(event.currentTarget, handleConfirmCreate);
  }, [handleConfirmCreate]);

  // Copy path to clipboard. The shared helper falls back to `execCommand('copy')` when the
  // Clipboard API is missing (plain-HTTP access) or rejects the write (some mobile browsers);
  // a single toast reports its outcome once it is known.
  const handleCopyPath = useCallback((item: FileTreeNode) => {
    void copyTextToClipboard(item.path).then((didCopy) => {
      if (didCopy) {
        showToast(t('fileTree.toast.pathCopied', 'Path copied to clipboard'), 'success');
      } else {
        showToast(t('fileTree.toast.copyFailed', 'Failed to copy path'), 'error');
      }
    });
  }, [showToast, t]);

  // Download a single file
  const downloadSingleFile = useCallback(async (item: FileTreeNode) => {
    if (!selectedProject) return;

    if (download) return download({ kind: 'project', projectId: selectedProject.projectId, path: item.path }, item.name);
    // Use the binary streaming endpoint so downloads preserve raw bytes.
    const response = await api.readFileBlob(selectedProject.projectId, item.path);

    if (!response.ok) {
      throw new Error('Failed to download file');
    }

    const blob = await response.blob();
    // The share hand-off keeps iOS PWAs from navigating to the blob URL.
    await saveOrShareBlob(blob, item.name);
  }, [download, selectedProject]);

  // Download folder as ZIP
  const downloadFolderAsZip = useCallback(async (folder: FileTreeNode) => {
    if (!selectedProject) return;

    const zip = new JSZip();

    // Recursively get all files in the folder
    const collectFiles = async (node: FileTreeNode, currentPath: string) => {
      const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;

      if (node.type === 'file') {
        const response = await api.readFileBlob(selectedProject.projectId, node.path);
        if (!response.ok) {
          throw new Error(`Failed to download "${node.name}" for ZIP export`);
        }

        // Store raw bytes in the archive so binary files stay intact.
        const fileBytes = await response.arrayBuffer();
        zip.file(fullPath, fileBytes);
      } else if (node.type === 'directory' && node.children) {
        // Recursively process children
        for (const child of node.children) {
          await collectFiles(child, fullPath);
        }
      }
    };

    // If the folder has children, process them
    if (folder.children && folder.children.length > 0) {
      for (const child of folder.children) {
        await collectFiles(child, '');
      }
    }

    // Generate ZIP file
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    // The share hand-off keeps iOS PWAs from navigating to the blob URL.
    await saveOrShareBlob(zipBlob, `${folder.name}.zip`);

    showToast(t('fileTree.toast.folderDownloaded', 'Folder downloaded as ZIP'), 'success');
  }, [selectedProject, showToast, t]);

  // Download file or folder. Declared after the two helpers it dispatches to so
  // it does not read them before initialization; both are memoized on
  // `selectedProject` plus stable values, so the dependency list is unchanged
  // in practice.
  const handleDownload = useCallback(async (item: FileTreeNode) => {
    if (!selectedProject) return;

    setOperationLoading(true);
    try {
      if (item.type === 'directory') {
        // Download folder as ZIP
        await downloadFolderAsZip(item);
      } else {
        // Download single file
        await downloadSingleFile(item);
      }
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [downloadFolderAsZip, downloadSingleFile, selectedProject, showToast]);

  return {
    // Rename operations
    renamingItem,
    renameValue,
    handleStartRename,
    handleCancelRename,
    handleConfirmRename,
    handleRenameInputBlur,
    setRenameValue: changeRenameValue,

    // Delete operations
    deleteConfirmation,
    handleStartDelete,
    handleCancelDelete,
    handleConfirmDelete,

    // Create operations
    isCreating,
    newItemParent,
    newItemType,
    newItemName,
    handleStartCreate,
    handleCancelCreate,
    handleConfirmCreate,
    handleCreateInputBlur,
    setNewItemName: changeNewItemName,

    // Other operations
    handleCopyPath,
    handleDownload,

    // Loading state
    operationLoading,

    // Validation
  };
}
