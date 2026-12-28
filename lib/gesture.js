const Config = require("./config");

function modifierHeld(event) {
  return event.altKey === true;
}

// Alt+PageDown and other chords repeat while text moves under a stationary
// pointer. Only a new press of the modifier requests a keyboard hover.
function modifierPressed(event) {
  return event.type === "keydown" && event.key === "Alt" && !event.repeat && modifierHeld(event);
}

function mouseActivation(event) {
  return event.button === 0 && modifierHeld(event);
}

function hoverDelay() {
  return Config.get("hoverDelay") ?? 0;
}

module.exports = { modifierHeld, modifierPressed, mouseActivation, hoverDelay };
