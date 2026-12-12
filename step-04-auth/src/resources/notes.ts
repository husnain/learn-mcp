import { McpServer, ResourceTemplate, type Variables } from "@modelcontextprotocol/server";

interface NoteRecord {
  title: string;
  body: string;
}

interface NoteMeta {
  title: string;
}

export function registerNoteResources(
  server: McpServer,
  kv: KVNamespace,
  userId: string,
  orgId: string,
): void {
  const prefix = `org:${orgId}:user:${userId}:note:`;

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const listing = await kv.list<NoteMeta>({ prefix });
        return {
          resources: listing.keys.map(({ name, metadata }) => ({
            uri: `note://${name.slice(prefix.length)}`,
            name: metadata?.title ?? "(untitled)",
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Note",
      description:
        "The full text of a saved note, identified by its ID. " +
        "URI form: note://{id}. Use resources/list to discover available IDs.",
      mimeType: "text/plain",
    },
    async (uri: URL, variables: Variables) => {
      const id = variables["id"] as string;
      const raw = await kv.get(`${prefix}${id}`);
      if (raw === null) {
        throw new Error(`Note "${id}" not found.`);
      }
      const record = JSON.parse(raw) as NoteRecord;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${record.title}\n\n${record.body}`,
          },
        ],
      };
    },
  );
}
