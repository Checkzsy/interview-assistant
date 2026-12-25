function isBoundsOnAnyDisplay(bounds, displays) {
  return displays.some(({ workArea: area }) => (
    bounds.x + bounds.width > area.x + 40
    && bounds.x < area.x + area.width - 40
    && bounds.y + bounds.height > area.y + 40
    && bounds.y < area.y + area.height - 40
  ));
}

function getDefaultOverlayBounds(workArea, preset) {
  return {
    x: workArea.x + Math.max(16, Math.round((workArea.width - preset.width) / 2)),
    y: workArea.y + Math.max(16, Math.round((workArea.height - preset.height) * 0.18)),
    width: preset.width,
    height: preset.height,
  };
}

module.exports = {
  isBoundsOnAnyDisplay,
  getDefaultOverlayBounds,
};
