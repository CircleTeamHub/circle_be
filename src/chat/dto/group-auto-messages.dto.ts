import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsString, Matches, ValidateNested } from 'class-validator';

// 这里只校验形状;去空白、长度、条数、关键词去重和敏感词在
// ChatGroupAutoMessageService 里一次做完(规则与常量都在那一处)。

export class SetGroupWelcomeDto {
  @ApiProperty({ description: '入群欢迎语,≤200 字;空串 = 关闭' })
  @IsString()
  text!: string;
}

export class GroupAutoReplyRuleDto {
  @ApiProperty({ description: '关键词,1–20 字,同一群内不分大小写唯一' })
  @IsString()
  keyword!: string;

  @ApiProperty({ description: '回复内容,1–200 字' })
  @IsString()
  replyText!: string;
}

export class SetGroupAutoRepliesDto {
  @ApiProperty({ description: '读取配置时返回的回复规则版本' })
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  replyRevision!: string;

  @ApiProperty({
    type: [GroupAutoReplyRuleDto],
    description: '整表替换,最多 20 条;按数组顺序匹配',
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GroupAutoReplyRuleDto)
  rules!: GroupAutoReplyRuleDto[];
}
