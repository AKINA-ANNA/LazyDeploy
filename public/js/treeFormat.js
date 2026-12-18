/** Render a nested file tree as an indented text tree. */
export function formatTree(nodes, rootLabel) {
  const label = rootLabel || '.';
  const lines = [`${label.replace(/[\\/]+$/, '')}/`];

  function draw(siblings, prefix) {
    siblings.forEach((node, index) => {
      const isLast = index === siblings.length - 1;
      const branch = isLast ? '└── ' : '├── ';
      const suffix = node.type === 'dir' ? '/' : '';
      const arrow = node.type === 'symlink' && node.target ? ` -> ${node.target}` : '';
      lines.push(`${prefix}${branch}${node.name}${suffix}${arrow}`);

      if (node.type === 'dir' && node.children.length > 0) {
        draw(node.children, `${prefix}${isLast ? '    ' : '│   '}`);
      }
    });
  }

  draw(nodes, '');
  return lines.join('\n');
}
