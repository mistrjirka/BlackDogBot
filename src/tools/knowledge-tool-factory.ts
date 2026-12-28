import { tool, Tool } from "ai";
import { addKnowledgeToolInputSchema, searchKnowledgeToolInputSchema, editKnowledgeToolInputSchema, sendMessageToolInputSchema } from "../shared/schemas/tool-schemas.js";
import { extractErrorMessage } from "../utils/error.js";
import { IKnowledgeDocument, IKnowledgeSearchResult, IKnowledgeSearchOptions } from "../shared/types/index.js";
export type MessageSender = (message: string) => Promise<string | null>;

interface IKnowledgeService {
  addKnowledgeDocumentAsync(content: string, collection?: string, metadata?: Record<string, unknown>): Promise<IKnowledgeDocument>;
  searchKnowledgeAsync(options: IKnowledgeSearchOptions): Promise<IKnowledgeSearchResult[]>;
  editKnowledgeDocumentAsync(id: string, collection: string, content: string, metadata?: Record<string, unknown>): Promise<void>;
}

interface IMessageService {
  sendAsync(message: string): Promise<string | null>;
}

interface IKnowledgeToolFactoryDependencies {
  knowledgeService: IKnowledgeService;
  messageService: IMessageService;
}

export function createKnowledgeToolFactory(deps: IKnowledgeToolFactoryDependencies) {
  const { knowledgeService, messageService } = deps;

  return {
    createAddKnowledgeTool: (): Tool => {
      return tool({
        description: "Store new knowledge in the knowledge base. The content will be embedded and made searchable.",
        inputSchema: addKnowledgeToolInputSchema,
        execute: async ({ knowledge: knowledgeContent, collection, metadata }: { knowledge: string; collection: string; metadata: Record<string, unknown> }): Promise<{ id: string; success: boolean; error?: string }> => {
          try {
            const doc: IKnowledgeDocument = await knowledgeService.addKnowledgeDocumentAsync(knowledgeContent, collection, metadata);
            return { id: doc.id, success: true };
          } catch (error: unknown) {
            const errorMessage: string = extractErrorMessage(error);
            return { id: "", success: false, error: errorMessage };
          }
        },
      });
    },

    createSearchKnowledgeTool: (): Tool => {
      return tool({
        description: "Search the knowledge base for relevant information. Returns matching documents ranked by relevance.",
        inputSchema: searchKnowledgeToolInputSchema,
        execute: async ({ query, collection, limit }: { query: string; collection: string; limit: number }): Promise<{ results: Array<{ id: string; content: string; score: number; metadata: Record<string, unknown> }> }> => {
          const options: IKnowledgeSearchOptions = { query, collection, limit, filter: null };
          const results: IKnowledgeSearchResult[] = await knowledgeService.searchKnowledgeAsync(options);

          return {
            results: results.map((r: IKnowledgeSearchResult) => ({
              id: r.id,
              content: r.content,
              score: r.score,
              metadata: r.metadata,
            })),
          };
        },
      });
    },

    createEditKnowledgeTool: (): Tool => {
      return tool({
        description: "Edit an existing knowledge document by ID. Updates the content and re-embeds it.",
        inputSchema: editKnowledgeToolInputSchema,
        execute: async ({ id, collection, content, metadata }: { id: string; collection: string; content: string; metadata?: Record<string, unknown> }): Promise<{ success: boolean; message: string }> => {
          try {
            await knowledgeService.editKnowledgeDocumentAsync(id, collection, content, metadata);
            return { success: true, message: "Knowledge document updated successfully." };
          } catch (error: unknown) {
            return { success: false, message: extractErrorMessage(error) };
          }
        },
      });
    },

    createSendMessageTool: (): ReturnType<typeof createSendMessageTool> => {
      return createSendMessageTool(messageService.sendAsync.bind(messageService));
    },

  };
}

export function createSendMessageTool(sender: MessageSender) {
  return tool({
    description:
      "Send a message to the user. Use this to communicate progress, ask clarifying questions, or deliver results.",
    inputSchema: sendMessageToolInputSchema,
    execute: async ({
      message,
    }: {
      message: string;
    }): Promise<{ sent: boolean; messageId: string | null; error?: string }> => {
      try {
        const messageId: string | null = await sender(message);
        return { sent: true, messageId };
      } catch (error: unknown) {
        const errorMessage: string = extractErrorMessage(error);
        return { sent: false, messageId: null, error: errorMessage };
      }
    },
  });
}
