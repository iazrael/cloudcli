import { useContext, useCallback, useRef, useState } from 'react';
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

const NAME_INPUT_BLUR_DELAY_MS = 100;

// Losing focus confirms only an unsent name triggered by the user moving focus
// away (never a blur caused by disabling the input while a request is in flight).
const confirmAfterBlur = (
  input: HTMLInputElement,
  stageRef: { current: NameInputStage },
  confirm: () => void,
) => {
  if (input.disabled || stageRef.current !== 'editing') return;

  setTimeout(() => {
    if (stageRef.current === 'editing') confirm();
  }, NAME_INPUT_BLUR_DELAY_MS);
};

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
  // Track create/rename stages independently so switching inputs never cancels
  // a just-blurred confirmation, and track live input values so a late refusal
  // only marks the exact name that was sent as refused.
  const renameStageRef = useRef<NameInputStage>('closed');
  const createStageRef = useRef<NameInputStage>('closed');
  const renameValueRef = useRef('');
  const newItemNameRef = useRef('');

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

  // Rename operations
  const handleStartRename = useCallback((item: FileTreeNode) => {
    // Leave createStageRef untouched so a pending blurred create still commits.
    renameStageRef.current = 'editing';
    renameValueRef.current = item.name;
    setRenamingItem(item);
    setRenameValue(item.name);
    setIsCreating(false);
  }, []);

  const handleCancelRename = useCallback(() => {
    renameStageRef.current = 'closed';
    setRenamingItem(null);
    setRenameValue('');
  }, []);

  const changeRenameValue = useCallback((value: string) => {
    if (renameStageRef.current === 'refused') renameStageRef.current = 'editing';
    renameValueRef.current = value;
    setRenameValue(value);
  }, []);

  const handleConfirmRename = useCallback(async () => {
    if (!renamingItem || !selectedProject) return;
    if (renameStageRef.current === 'sending' || renameStageRef.current === 'closed') return;

    const error = validateFilename(renameValue);
    if (error) {
      showToast(error, 'error');
      return;
    }

    if (renameValue === renamingItem.name) {
      handleCancelRename();
      return;
    }

    renameStageRef.current = 'sending';
    setOperationLoading(true);
    try {
      const response = await api.renameFile(selectedProject.projectId, {
        oldPath: renamingItem.path,
        newName: renameValue,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to rename');
      }

      showToast(t('fileTree.toast.renamed', 'Renamed successfully'), 'success');
      onRefresh();
      handleCancelRename();
    } catch (err) {
      if (renameStageRef.current === 'sending') {
        renameStageRef.current = renameValueRef.current === renameValue ? 'refused' : 'editing';
      }
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [renamingItem, renameValue, selectedProject, validateFilename, showToast, t, onRefresh, handleCancelRename]);

  const handleRenameInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    confirmAfterBlur(event.currentTarget, renameStageRef, handleConfirmRename);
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
    // Leave renameStageRef untouched so a pending blurred rename still commits.
    createStageRef.current = 'editing';
    newItemNameRef.current = defaultName;
    setNewItemParent(parentPath || '');
    setNewItemType(type);
    setNewItemName(defaultName);
    setIsCreating(true);
    setRenamingItem(null);
  }, []);

  const handleCancelCreate = useCallback(() => {
    createStageRef.current = 'closed';
    setIsCreating(false);
    setNewItemParent('');
    setNewItemName('');
  }, []);

  const changeNewItemName = useCallback((name: string) => {
    if (createStageRef.current === 'refused') createStageRef.current = 'editing';
    newItemNameRef.current = name;
    setNewItemName(name);
  }, []);

  const handleConfirmCreate = useCallback(async () => {
    if (!selectedProject) return;
    if (createStageRef.current === 'sending' || createStageRef.current === 'closed') return;

    const error = validateFilename(newItemName);
    if (error) {
      showToast(error, 'error');
      return;
    }

    createStageRef.current = 'sending';
    setOperationLoading(true);
    try {
      const response = await api.createFile(selectedProject.projectId, {
        path: newItemParent,
        type: newItemType,
        name: newItemName,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to create');
      }

      showToast(
        newItemType === 'file'
          ? t('fileTree.toast.fileCreated', 'File created successfully')
          : t('fileTree.toast.folderCreated', 'Folder created successfully'),
        'success'
      );
      onRefresh();
      handleCancelCreate();
    } catch (err) {
      if (createStageRef.current === 'sending') {
        createStageRef.current = newItemNameRef.current === newItemName ? 'refused' : 'editing';
      }
      showToast((err as Error).message, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [selectedProject, newItemParent, newItemType, newItemName, validateFilename, showToast, t, onRefresh, handleCancelCreate]);

  const handleCreateInputBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    confirmAfterBlur(event.currentTarget, createStageRef, handleConfirmCreate);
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
