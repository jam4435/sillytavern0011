import React, { useEffect, useRef } from 'react';
import { Icons } from './Icons';
import { ActivePanel } from '../types';

const openModalCloseStack: Array<() => void> = [];

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  titleMeta?: React.ReactNode;
  type: ActivePanel;
  children: React.ReactNode;
  overlayClassName?: string;
  boxClassName?: string;
  contentClassName?: string;
  showPaperTexture?: boolean;
  showCloseButton?: boolean;
}

const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  titleMeta,
  type,
  children,
  overlayClassName = '',
  boxClassName = '',
  contentClassName = '',
  showPaperTexture = true,
  showCloseButton = true,
}) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen || !showCloseButton) return;

    const closeHandler = () => onCloseRef.current();
    openModalCloseStack.push(closeHandler);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (openModalCloseStack[openModalCloseStack.length - 1] !== closeHandler) return;
      event.preventDefault();
      closeHandler();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const index = openModalCloseStack.lastIndexOf(closeHandler);
      if (index >= 0) {
        openModalCloseStack.splice(index, 1);
      }
    };
  }, [isOpen, showCloseButton]);

  if (!isOpen) return null;

  return (
    <div className={`modal-overlay ${overlayClassName}`.trim()} onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`modal-box modal-${type.toLowerCase()} ${boxClassName}`.trim()}
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="modal-header">
          <div className="modal-title-group">
            <div className="title-bar"></div>
            <h2 className="modal-title">{title}</h2>
            {titleMeta ? <span className="modal-title-meta">{titleMeta}</span> : null}
          </div>
          {showCloseButton && (
            <button
              onClick={onClose}
              className="modal-close-btn"
              aria-label={`关闭${title}`}
              data-wuxia-automation="close-modal"
            >
              <Icons.Close />
            </button>
          )}
        </div>

        {/* Decorative Corners */}
        <div className="corner-dec corner-tl"></div>
        <div className="corner-dec corner-tr"></div>
        <div className="corner-dec corner-bl"></div>
        <div className="corner-dec corner-br"></div>

        {/* Body */}
        <div className={`modal-content ${contentClassName}`.trim()}>
          {showPaperTexture && <div className="modal-paper-texture" aria-hidden="true"></div>}
          {children}
        </div>
      </div>
    </div>
  );
};

export default Modal;
