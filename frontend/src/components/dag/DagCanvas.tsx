'use client';

import * as React from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  addEdge,
  applyNodeChanges,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  type ReactFlowInstance,
  type ReactFlowProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { CapabilityNode, type CapabilityNodeData } from './CapabilityNode';
import { useTheme } from '@/components/theme/theme-provider';

const nodeTypes = { capability: CapabilityNode };

export type DagNode = Node<CapabilityNodeData>;

/** Lowest zoom the canvas allows, so a wide plan still fits a narrow column. */
const MIN_ZOOM = 0.15;

export interface DagCanvasProps {
  nodes: DagNode[];
  edges: Edge[];
  onNodesChange?: (nodes: DagNode[]) => void;
  onEdgesChange?: (edges: Edge[]) => void;
  onConnect?: (source: string, target: string) => void;
  onNodeClick?: (nodeId: string) => void;
  readOnly?: boolean;
}

export function DagCanvas({ nodes, edges, onNodesChange, onEdgesChange, onConnect, onNodeClick, readOnly = false }: DagCanvasProps) {
  const flowInstance = React.useRef<ReactFlowInstance<Node, Edge> | null>(null);
  const { theme } = useTheme();

  // Refit whenever the set of nodes changes (a template or plan replaces the
  // canvas), not merely its size. React Flow ignores nodes it has not
  // measured yet, so the fit waits for the frame after they render.
  const nodeSetKey = nodes.map((node) => node.id).join('\u0000');
  React.useEffect(() => {
    if (!flowInstance.current || nodeSetKey === '') return;
    const frame = requestAnimationFrame(() => {
      void flowInstance.current?.fitView({ padding: 0.2, duration: 150 });
    });
    return () => cancelAnimationFrame(frame);
  }, [nodeSetKey]);

  const handleNodesChange = React.useCallback(
    (changes: NodeChange[]) => {
      if (readOnly) return;
      onNodesChange?.(applyNodeChanges(changes, nodes) as DagNode[]);
    },
    [nodes, onNodesChange, readOnly],
  );

  const handleConnect = React.useCallback(
    (connection: Connection) => {
      if (readOnly) return;
      if (!connection.source || !connection.target) return;
      onConnect?.(connection.source, connection.target);
      onEdgesChange?.(addEdge({ ...connection, id: `${connection.source}-${connection.target}` }, edges));
    },
    [edges, onConnect, onEdgesChange, readOnly],
  );

  const reactFlowProps: ReactFlowProps = React.useMemo(
    () => ({
      nodes,
      edges,
      onNodesChange: handleNodesChange,
      onConnect: handleConnect,
      onNodeClick: (_e, node) => onNodeClick?.(node.id),
      nodeTypes,
      fitView: true,
      fitViewOptions: { padding: 0.2 },
      // The canvas column can be narrow; the default 0.5 floor would stop a
      // plan of a few nodes from fitting at all.
      minZoom: MIN_ZOOM,
      colorMode: theme,
      onInit: (instance) => {
        flowInstance.current = instance;
      },
      proOptions: { hideAttribution: true },
      nodesDraggable: !readOnly,
      nodesConnectable: !readOnly,
      elementsSelectable: true,
    }),
    [nodes, edges, handleNodesChange, handleConnect, onNodeClick, readOnly, theme],
  );

  return (
    <div className="h-[600px] w-full border rounded">
      <ReactFlow {...reactFlowProps}>
        <Background gap={16} />
        <Controls />
        <MiniMap pannable zoomable />
      </ReactFlow>
    </div>
  );
}
