import { McpServer, ResourceTemplate, type Variables } from "@modelcontextprotocol/server";

interface NoteRecord {
  title: string;
  body: string;
}

interface NoteMeta {
  title: string;
}

const NOTE_PREFIX = "note:";

export function registerNoteResources(server: McpServer, kv: KVNamespace): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const listing = await kv.list<NoteMeta>({ prefix: NOTE_PREFIX });
        return {
          resources: listing.keys.map(({ name, metadata }) => ({
            uri: `note://${name.slice(NOTE_PREFIX.length)}`,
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
      const raw = await kv.get(`${NOTE_PREFIX}${id}`);
      if (raw === null) {
        throw new Error(`Note "${id}" not found.`);
      }
      const record = JSON.parse(raw) as NoteRecord;
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: `${record.title}\n\n${record.body}`,
        }],
      };
    },
  );
}
