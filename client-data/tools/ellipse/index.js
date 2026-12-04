import { ellipseCenter, ellipseRadius } from "../shape_geometry.js";
import {
  constrainEqualSpanToBoard,
  createShapeToolBoot,
} from "../shape_tool.js";

export {
  cancelShapeToolTouchGesture as cancelTouchGesture,
  quitShapeTool as onquit,
  disconnectShapeTool as onSocketDisconnect,
  rejectShapeMutation as onMutationRejected,
  shapeToolMessage as onMessage,
  drawShapeTool as draw,
  moveShapeTool as move,
  pressShapeTool as press,
  releaseShapeTool as release,
} from "../shape_tool.js";

export const boot = createShapeToolBoot({
  toolId: "ellipse",
  secondary: {
    name: "Circle",
    icon: "icon-circle.svg",
    constrain: constrainEqualSpanToBoard,
    duringDrag: true,
  },
  uidPrefix: "e",
  applyShapeGeometry: (shape, data) => {
    const ellipse = /** @type {SVGEllipseElement} */ (shape);
    const x = data.x ?? data.x2;
    const y = data.y ?? data.y2;
    ellipse.cx.baseVal.value = ellipseCenter(x, data.x2);
    ellipse.cy.baseVal.value = ellipseCenter(y, data.y2);
    ellipse.rx.baseVal.value = ellipseRadius(x, data.x2);
    ellipse.ry.baseVal.value = ellipseRadius(y, data.y2);
  },
});
