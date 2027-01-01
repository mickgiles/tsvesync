import { contractSuite } from '../helpers/contract';
import { CONTRACT_SCOPES } from '../helpers/contract-scope';

contractSuite('purifier', {
  only: CONTRACT_SCOPES['purifier-ext'].only,
});
