import { useEffect, useId, useRef } from "react";

export default function Modal({ title, children, onClose }) {
  const dialogRef = useRef(null);
  const titleId = useId();

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (!dlg.open) {
      dlg.showModal();
    }
    return () => {
      if (dlg.open) dlg.close();
    };
  }, []);

  const handleBackdropClick = (e) => {
    if (e.target === dialogRef.current) {
      onClose?.();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="admin-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose?.();
      }}
      onClick={handleBackdropClick}
    >
      <div className="admin-dialog__panel" onClick={(e) => e.stopPropagation()}>
        <div className="admin-dialog__header">
          <h2 id={titleId} className="admin-dialog__title">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup dialog"
            className="admin-dialog__close"
          >
            <i className="bi bi-x-lg" aria-hidden="true" />
          </button>
        </div>
        <div className="admin-dialog__body">{children}</div>
      </div>
    </dialog>
  );
}
