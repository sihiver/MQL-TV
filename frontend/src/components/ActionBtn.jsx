export default function ActionBtn({ icon, label, title, onClick, color }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title || label}
      aria-label={title || label}
      className="action-btn"
      style={{
        background: `${color}18`,
        border: `1px solid ${color}44`,
        color,
      }}
    >
      {icon ? <i className={`bi ${icon}`} aria-hidden="true" /> : label}
    </button>
  );
}
